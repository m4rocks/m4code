import { mkdirSync } from "node:fs";
import { join } from "node:path";

import { Effect } from "effect";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { HOST_STOPPED, newThread } from "./core/sessions.ts";
import { markResumeOnStartup } from "./session/queue-state.ts";
import { resumeOnStartup, STARTUP_CONTINUE } from "./start.ts";
import { Db } from "./store/db.ts";
import { closeTestHosts, testHost, type TestHost } from "./test-host.ts";
import { newMessage } from "./threads/create.ts";

vi.setConfig({ testTimeout: 60_000 });
afterEach(closeTestHosts);

const WAIT = { timeout: 20_000, interval: 20 };

async function working(h: TestHost): Promise<ReturnType<TestHost["add"]>> {
  const thread = h.add();
  h.host.sessions.deliver(thread.id, newMessage("work on it"), false);
  await vi.waitFor(() => expect(h.agents[0]?.prompts).toHaveLength(1), WAIT);
  expect(h.host.db.thread(thread.id)?.status).toBe("working");
  return thread;
}

describe("auto-resume on startup", () => {
  it("records a turn cut off by a clean host stop and carries it on at the next start when enabled", async () => {
    const first = await testHost();
    first.host.settings.set([["auto_resume_on_startup", true]], false);
    const thread = await working(first);
    await Effect.runPromise(first.host.sessions.stopAll(5_000));
    expect(first.host.db.thread(thread.id)).toMatchObject({ status: "stopped", statusReason: HOST_STOPPED });
    expect(first.host.db.threadMeta(thread.id)["resumeOnStartup"]).toBe(true);
    const run = first.host.db
      .prepare("SELECT status, error_class, error_message FROM runs WHERE thread_id = ?1")
      .get(thread.id) as { status: string; error_class: string; error_message: string } | undefined;
    expect(run).toEqual({
      status: "interrupted",
      error_class: "host_stopped",
      error_message: "The host stopped during this turn.",
    });

    const next = await testHost({ data: join(first.folder, "data") });
    resumeOnStartup(next.host);
    await vi.waitFor(() => expect(next.agents[0]?.prompts).toHaveLength(1), WAIT);
    expect(next.agents[0]?.promptText(0)).toContain(STARTUP_CONTINUE);
    expect(next.host.db.threadMeta(thread.id)["resumeOnStartup"]).toBeUndefined();
    expect(next.host.db.entryOrigins(thread.id)).toContainEqual({ kind: "startupResume" });
  });

  it("records a turn cut off by a crash for auto-resume, but not a closed session or a subagent", async () => {
    const first = await testHost();
    const data = join(first.folder, "crashed");
    mkdirSync(data);
    const db = Db.open(Db.path(data));
    const workingThread = newThread("/repo", null, "claude");
    db.insertThread({ ...workingThread, status: "working" });
    db.startRun(workingThread.id, "claude", null, null, null, 0);
    const closed = newThread("/repo", null, "claude");
    db.insertThread({ ...closed, status: "working" });
    db.setStamp(closed.id, "closed", 1);
    db.startRun(closed.id, "claude", null, null, null, 0);
    const child = newThread("/repo", null, "claude");
    db.insertThread({ ...child, status: "working", parentId: "parent" });
    db.startRun(child.id, "claude", null, null, null, 0);
    db.close();

    const next = await testHost({ data });
    for (const thread of [workingThread, closed, child]) {
      expect(next.host.db.thread(thread.id)).toMatchObject({ status: "stopped", statusReason: HOST_STOPPED });
    }
    expect(next.host.db.threadMeta(workingThread.id)["resumeOnStartup"]).toBe(true);
    expect(next.host.db.threadMeta(closed.id)["resumeOnStartup"]).toBeUndefined();
    expect(next.host.db.threadMeta(child.id)["resumeOnStartup"]).toBeUndefined();
  });

  it("clears the mark when disabled, so enabling it later never revives an older session", async () => {
    const first = await testHost();
    const thread = await working(first);
    await Effect.runPromise(first.host.sessions.stopAll(5_000));
    expect(first.host.db.threadMeta(thread.id)["resumeOnStartup"]).toBe(true);

    const next = await testHost({ data: join(first.folder, "data") });
    resumeOnStartup(next.host);
    expect(next.host.db.threadMeta(thread.id)["resumeOnStartup"]).toBeUndefined();
    for (let turn = 0; turn < 20; turn++) await new Promise((done) => setImmediate(done));
    expect(next.agents).toHaveLength(0);

    next.host.settings.set([["auto_resume_on_startup", true]], false);
    resumeOnStartup(next.host);
    for (let turn = 0; turn < 20; turn++) await new Promise((done) => setImmediate(done));
    expect(next.agents).toHaveLength(0);
  });

  it("resumes an interrupted session before a queued message, then processes the queue", async () => {
    const first = await testHost();
    first.host.settings.set([["auto_resume_on_startup", true]], false);
    const thread = await working(first);
    first.host.sessions.deliver(thread.id, newMessage("queued work"), false);
    await vi.waitFor(() => expect(first.host.db.queued(thread.id).map((message) => message.text)).toEqual(["queued work"]), WAIT);
    await Effect.runPromise(first.host.sessions.stopAll(5_000));
    expect(first.host.db.threadMeta(thread.id)["resumeOnStartup"]).toBe(true);

    const next = await testHost({ data: join(first.folder, "data") });
    resumeOnStartup(next.host);
    await vi.waitFor(() => expect(next.agents[0]?.prompts).toHaveLength(1), WAIT);
    expect(next.agents[0]?.promptText(0)).toContain(STARTUP_CONTINUE);
    expect(next.agents[0]?.promptText(0)).not.toContain("queued work");
    next.agents[0]!.prompts[0]!.answer({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(next.agents[0]?.prompts).toHaveLength(2), WAIT);
    expect(next.agents[0]?.promptText(1)).toContain("queued work");
    expect(next.host.db.queued(thread.id)).toEqual([]);
  });

  it("marks a turn waiting on the user for auto-resume when the host stops", async () => {
    const first = await testHost();
    first.host.settings.set([["auto_resume_on_startup", true]], false);
    const thread = await working(first);
    first.agents[0]!.emit({
      type: "permission",
      id: 7,
      params: {
        sessionId: "s1",
        toolCall: { title: "Run rm", kind: "execute" },
        options: [{ optionId: "yes", name: "Allow", kind: "allow_once" }],
      },
    });
    await vi.waitFor(() => expect(first.host.db.thread(thread.id)?.status).toBe("needsYou"), WAIT);
    await Effect.runPromise(first.host.sessions.stopAll(5_000));
    expect(first.host.db.thread(thread.id)).toMatchObject({ status: "stopped", statusReason: HOST_STOPPED });
    expect(first.host.db.threadMeta(thread.id)["resumeOnStartup"]).toBe(true);
    const run = first.host.db
      .prepare("SELECT status, error_class, error_message FROM runs WHERE thread_id = ?1")
      .get(thread.id) as { status: string; error_class: string; error_message: string } | undefined;
    expect(run).toEqual({
      status: "interrupted",
      error_class: "host_stopped",
      error_message: "The host stopped during this turn.",
    });
  });

  it("keeps a thread's mark when queueing its continuation fails, so a retry still resumes it", async () => {
    const h = await testHost();
    h.host.settings.set([["auto_resume_on_startup", true]], false);
    const thread = h.add();
    markResumeOnStartup(h.host.db, thread.id);
    h.host.db.connection.exec(
      "CREATE TRIGGER fail_resume_queue BEFORE INSERT ON queued_messages BEGIN SELECT RAISE(ABORT, 'fail'); END",
    );
    resumeOnStartup(h.host);
    expect(h.host.db.threadMeta(thread.id)["resumeOnStartup"]).toBe(true);
    expect(h.host.db.queued(thread.id)).toEqual([]);
    expect(h.agents).toHaveLength(0);
    h.host.db.connection.exec("DROP TRIGGER fail_resume_queue");
    resumeOnStartup(h.host);
    await vi.waitFor(() => expect(h.agents[0]?.prompts).toHaveLength(1), WAIT);
    expect(h.host.db.threadMeta(thread.id)["resumeOnStartup"]).toBeUndefined();
    expect(h.agents[0]?.promptText(0)).toContain(STARTUP_CONTINUE);
  });

  it("clears a stale resume mark when the user sends a message", async () => {
    const h = await testHost();
    h.host.settings.set([["auto_resume_on_startup", true]], false);
    const thread = h.add();
    markResumeOnStartup(h.host.db, thread.id);
    h.host.sessions.deliver(thread.id, newMessage("carry on"), false);
    await vi.waitFor(() => expect(h.agents[0]?.prompts).toHaveLength(1), WAIT);
    expect(h.host.db.threadMeta(thread.id)["resumeOnStartup"]).toBeUndefined();
    expect(h.agents[0]?.promptText(0)).toContain("carry on");
    expect(h.agents[0]?.promptText(0)).not.toContain(STARTUP_CONTINUE);
  });

  it("does not mark a turn the user stopped before the host stopped", async () => {
    const first = await testHost();
    first.host.settings.set([["auto_resume_on_startup", true]], false);
    const thread = await working(first);
    first.host.sessions.tellRunning(thread.id, { type: "interrupt" });
    await vi.waitFor(() => expect(first.agents[0]?.cancels).toBe(1), WAIT);
    await Effect.runPromise(first.host.sessions.stopAll(5_000));
    expect(first.host.db.thread(thread.id)).toMatchObject({ status: "stopped", statusReason: "Stopped" });
    expect(first.host.db.threadMeta(thread.id)["resumeOnStartup"]).toBeUndefined();
    const run = first.host.db
      .prepare("SELECT status, error_class, error_message FROM runs WHERE thread_id = ?1")
      .get(thread.id) as { status: string; error_class: string | null; error_message: string | null } | undefined;
    expect(run).toEqual({ status: "cancelled", error_class: null, error_message: null });
  });

  it("skips sessions whose queue was stopped and clears their mark", async () => {
    const h = await testHost();
    h.host.settings.set([["auto_resume_on_startup", true]], false);
    const thread = h.add();
    markResumeOnStartup(h.host.db, thread.id);
    h.host.db.updateThreadMeta(thread.id, (meta) => {
      meta["queueStopped"] = true;
    });
    resumeOnStartup(h.host);
    expect(h.host.db.threadMeta(thread.id)["resumeOnStartup"]).toBeUndefined();
    for (let turn = 0; turn < 20; turn++) await new Promise((done) => setImmediate(done));
    expect(h.agents).toHaveLength(0);
  });
});
