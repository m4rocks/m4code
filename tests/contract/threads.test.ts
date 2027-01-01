// `threads.*` and `projects.*`.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { beforeAll, describe, expect, test } from "vite-plus/test";

import { refuses, type Client, type Json } from "./lib/client.ts";
import { pictureAgent } from "./lib/agents.ts";
import { eventually, git, Host, outsideDir } from "./lib/host.ts";

let host: Host;
let client: Client;
beforeAll(async () => {
  host = await Host.start();
  client = await host.connect();
});

const row = (id: string) => client.threads[id];
const state = (id: string) => client.states[id];
const users = (entries: Json[]) => entries.flatMap((e) => e.User ?? []);
const create = (params: Json) => client.call("threads.create", { cwd: host.work, harness: "claude", attachments: [], side: false, worktree: false, ...params });
const triage = (id: string, action: string, extra: Json = {}) => client.call("threads.triage", { id, action, ...extra });
const NO_THREAD = "No such thread.";

describe("threads.create", () => {
  test("answers the row, publishes it, and makes the folder a trusted project", async () => {
    const mark = client.mark();
    const thread = await create({});
    expect(thread).toMatchObject({ cwd: host.work, title: "New session", harness: "claude", parentId: null, side: false, worktree: null, closedAt: null, pinnedAt: null, snoozedUntil: null });
    expect(thread.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7/);
    await client.event("its row", (e) => e.type === "thread" && e.thread.id === thread.id, mark);
    const welcome = (await host.connect()).welcome;
    expect(welcome.projects.find((p: Json) => p.id === thread.projectId)).toMatchObject({ path: host.work, trusted: true });
  });

  test("a folder inside a project joins it", async () => {
    const parent = await create({});
    mkdirSync(join(host.work, "inside"));
    const thread = await create({ cwd: join(host.work, "inside") });
    expect(thread.projectId).toBe(parent.projectId);
  });

  test("takes the model, effort and permission asked for, and the new-session defaults otherwise", async () => {
    const asked = await create({ model: "fake-fast", effort: "high", permission: "read-only" });
    expect(asked).toMatchObject({ model: "fake-fast", effort: "high", permission: "read-only" });
    await client.call("settings.set", { path: "new_session", value: { model: "fake-default", effort: "low", permission_mode: "full-access" } });
    try {
      expect(await create({})).toMatchObject({ model: "fake-default", effort: "low", permission: "full-access" });
      // A subagent runs at its model's own effort.
      const parent = await create({});
      expect((await create({ parentId: parent.id })).effort).toBeNull();
      // The default model is the default harness's; effort and permission go to every harness.
      expect(await create({ harness: "codex" })).toMatchObject({ effort: "low", permission: "full-access" });
    } finally {
      await client.call("settings.set", { path: "new_session", value: { model: null, effort: null, permission_mode: null } });
    }
  });

  test("a folder that is gone, a file, a system folder and home are refused", async () => {
    await refuses(create({ cwd: join(host.work, "no-such", "x") }), "not_found", `${join(host.work, "no-such", "x")} does not exist.`);
    writeFileSync(join(host.work, "a-file"), "");
    await refuses(create({ cwd: join(host.work, "a-file") }), "not_found", `${join(host.work, "a-file")} is not a folder.`);
    const root = process.platform === "win32" ? "C:\\" : "/";
    await refuses(create({ cwd: root }), "bad_request", `${root} is a system folder, not a project.`);
    const system = process.platform === "win32" ? "C:\\Windows" : "/etc";
    await refuses(create({ cwd: system }), "bad_request", /is a system folder, not a project\.$/);
  });

  test("home itself is no project", async () => {
    const homed = await Host.start({ home: true });
    const other = await homed.connect();
    const home = other.welcome.home;
    await refuses(other.call("threads.create", { cwd: home, attachments: [], side: false, worktree: false }), "bad_request", `${home} is a system folder, not a project.`);
  });

  test("without the orchestrate scope, only a folder the host already works in", async () => {
    await create({});
    const device = await host.pair("writer", ["read", "write"]);
    const limited = await host.connect({}, device.token);
    const outside = outsideDir();
    const params = { harness: "claude", attachments: [], side: false, worktree: false };
    await refuses(limited.call("threads.create", { cwd: outside, ...params }), "forbidden", `${outside} is outside the folders this host may work in.`);
    await refuses(limited.call("projects.add", { path: outside }), "forbidden", `${outside} is outside the folders this host may work in.`);
    expect((await limited.call("threads.create", { cwd: host.work, ...params })).cwd).toBe(host.work);
    // The window may add it, and then the device may work in it.
    expect((await client.call("threads.create", { cwd: outside, ...params })).cwd).toBe(outside);
    expect((await limited.call("threads.create", { cwd: outside, ...params })).cwd).toBe(outside);
  });

  test("an attachment that is gone creates nothing", async () => {
    const before = (await host.connect()).welcome.threads.length;
    await refuses(create({ prompt: "x", attachments: ["gone"] }), "not_found", /attach it again\.$/);
    expect((await host.connect()).welcome.threads.length).toBe(before);
  });
});

describe("threads.get and threads.unsubscribe", () => {
  test("answers the detail with a timestamp per entry, and subscribes", async () => {
    const thread = await client.chat(host.work);
    const other = await host.connect();
    const detail = await other.call("threads.get", { id: thread.id });
    expect(detail.summary.id).toBe(thread.id);
    expect(detail.entryTimestamps).toHaveLength(detail.entries.length);
    expect(detail.state).toMatchObject({ pending: [], queued: [] });
    const mark = other.mark();
    await client.say(thread.id, "seen by both");
    await other.event("an entry", (e) => e.type === "entry" && e.entry.Agent === "ok: seen by both", mark);
  });

  test("after unsubscribe, no more entry or state events", async () => {
    const thread = await client.chat(host.work);
    const other = await host.connect();
    await other.call("threads.get", { id: thread.id });
    expect(await other.call("threads.unsubscribe", { id: thread.id })).toBeNull();
    const mark = other.mark();
    await client.say(thread.id, "not for the other");
    await other.until("the row, which everyone gets", () => other.events.slice(mark).some((e) => e.type === "thread" && e.thread.id === thread.id && e.thread.status === "idle"));
    // Notices name the session and go to every socket.
    expect(other.events.slice(mark).filter((e) => e.threadId === thread.id && e.type !== "notify")).toEqual([]);
  });

  test("reading marks the session visited; an unknown one is not found", async () => {
    const thread = await client.chat(host.work);
    await triage(thread.id, "unread");
    await client.until("unread", () => row(thread.id).lastVisitedAt === 0);
    const detail = await client.call("threads.get", { id: thread.id });
    expect(detail.summary.lastVisitedAt).toBeGreaterThan(0);
    await refuses(client.call("threads.get", { id: "nope" }), "not_found", NO_THREAD);
  });

  test("a session with a stopped agent reads from the store", async () => {
    const fresh = await Host.start();
    let c = await fresh.connect();
    const thread = await c.chat(fresh.work);
    const before = await c.call("threads.get", { id: thread.id });
    await fresh.kill();
    await fresh.boot();
    c = await fresh.connect();
    const after = await c.call("threads.get", { id: thread.id });
    expect(after.entries).toEqual(before.entries);
    expect(after.entryTimestamps).toEqual(before.entryTimestamps);
    expect(after.summary.status).toBe("stopped");
  });
});

describe("threads.warm", () => {
  test("starts a stopped session's agent without sending anything", async () => {
    const fresh = await Host.start();
    let c = await fresh.connect();
    const thread = await c.chat(fresh.work);
    await fresh.kill();
    await fresh.boot();
    c = await fresh.connect();
    await c.call("threads.get", { id: thread.id });
    const prompts = fresh.prompts().length;
    expect(c.status(thread.id)).toBe("stopped");
    expect(await c.call("threads.warm", { id: thread.id })).toBeNull();
    await c.until("its agent ready", () => c.status(thread.id) === "idle");
    expect(fresh.prompts().length).toBe(prompts);
    await refuses(c.call("threads.warm", { id: "nope" }), "not_found", NO_THREAD);
  });
});

describe("renaming and titles", () => {
  test("threads.rename trims and publishes", async () => {
    const thread = await client.chat(host.work);
    expect(await client.call("threads.rename", { id: thread.id, title: "  My title  " })).toBeNull();
    await client.until("the row", () => row(thread.id).title === "My title");
    await refuses(client.call("threads.rename", { id: "nope", title: "x" }), "not_found", NO_THREAD);
  });

  test("threads.regenerateTitle asks the model about the conversation", async () => {
    // A message that makes the fake agent answer the title request with text alone.
    const thread = await client.create(host.work, { prompt: "name me\nTask: divide nothing" });
    await client.replied(thread.id, "components");
    await client.call("settings.set", { path: "text_generation_model", value: null });
    await refuses(client.call("threads.regenerateTitle", { id: thread.id }), "bad_request", "No model is available to generate a title.");
    await client.call("settings.set", { path: "text_generation_model", value: { harness: "claude", id: "fake-default" } });
    const title = await client.call("threads.regenerateTitle", { id: thread.id });
    expect(title).toBe('{"components":[]}');
    await client.until("the row", () => row(thread.id).title === title);
  });

  test("threads.regenerateTitle needs a session with messages", async () => {
    const empty = await create({});
    await refuses(client.call("threads.regenerateTitle", { id: empty.id }), "bad_request", "This session has no messages to title yet.");
    await refuses(client.call("threads.regenerateTitle", { id: "nope" }), "not_found", "No such session.");
  });
});

describe("threads.delete", () => {
  test("removes the session and its subagents, deepest first", async () => {
    const parent = await client.chat(host.work);
    const child = await create({ parentId: parent.id });
    const grandchild = await create({ parentId: child.id });
    const mark = client.mark();
    expect(await client.call("threads.delete", { id: parent.id })).toBeNull();
    await client.event("the parent's removal", (e) => e.type === "threadRemoved" && e.id === parent.id, mark);
    expect(client.events.slice(mark).filter((e) => e.type === "threadRemoved").map((e) => e.id)).toEqual([grandchild.id, child.id, parent.id]);
    await refuses(client.call("threads.get", { id: parent.id }), "not_found", NO_THREAD);
    await refuses(client.call("threads.get", { id: child.id }), "not_found", NO_THREAD);
    await refuses(client.call("threads.delete", { id: parent.id }), "not_found", NO_THREAD);
  });
});

describe("threads.deleteOld", () => {
  test("dry-runs and deletes only unpinned, unsnoozed closed roots older than the cutoff", async () => {
    const oldRoot = await client.chat(host.work);
    const recentClosed = await client.chat(host.work);
    const pinnedOld = await client.chat(host.work);
    await triage(oldRoot.id, "close");
    await triage(recentClosed.id, "close");
    await triage(pinnedOld.id, "close");
    await triage(pinnedOld.id, "pin", { on: true });

    const longAgo = Date.now() - 31 * 86_400_000;
    host.db((db) => {
      db.prepare("UPDATE threads SET closed_at = ?, last_activity = ? WHERE id IN (?, ?)").run(longAgo, longAgo, oldRoot.id, pinnedOld.id);
    });

    await refuses(client.call("threads.deleteOld", { olderThanDays: 0 }), "bad_request", /positive/i);

    const preview = await client.call("threads.deleteOld", { olderThanDays: 30, dryRun: true });
    expect(preview).toEqual({ count: 1, deleted: [] });
    expect(await client.call("threads.get", { id: oldRoot.id })).toBeTruthy();

    const mark = client.mark();
    const removed = await client.call("threads.deleteOld", { olderThanDays: 30 });
    expect(removed).toEqual({ count: 1, deleted: [oldRoot.id] });
    await client.event("the old root's removal", (e) => e.type === "threadRemoved" && e.id === oldRoot.id, mark);
    await refuses(client.call("threads.get", { id: oldRoot.id }), "not_found", NO_THREAD);
    expect(await client.call("threads.get", { id: recentClosed.id })).toBeTruthy();
    expect(await client.call("threads.get", { id: pinnedOld.id })).toBeTruthy();
  });
});

describe("options", () => {
  test("threads.setOption sets model and effort on the row and in the agent", async () => {
    const thread = await client.chat(host.work);
    expect(await client.call("threads.setOption", { id: thread.id, category: "model", value: "fake-fast" })).toBeNull();
    await client.until("the agent's choice", () => state(thread.id).config.find((c: Json) => c.id === "model").current === "fake-fast");
    expect(row(thread.id).model).toBe("fake-fast");
  });

  test("threads.setOption of another category goes to the agent alone, and needs a thread", async () => {
    const thread = await client.chat(host.work);
    expect(await client.call("threads.setOption", { id: thread.id, category: "other", value: "x" })).toBeNull();
    await refuses(client.call("threads.setOption", { id: "nope", category: "model", value: "x" }), "not_found", NO_THREAD);
    await refuses(client.call("threads.setOption", { id: thread.id, category: "model" }), "bad_request", /^Bad parameters: missing field `value`/);
  });

  test("threads.setProjectOnly", async () => {
    const thread = await client.chat(host.work);
    if (process.platform !== "darwin") {
      await refuses(client.call("threads.setProjectOnly", { id: thread.id, on: true }), "bad_request", /on macOS/);
      return;
    }
    expect(await client.call("threads.setProjectOnly", { id: thread.id, on: true })).toBeNull();
    await client.until("the restart", () => client.text(thread.id).includes("Keeping its writes in this project"));
    // The agent starts again inside the block, and goes on with the conversation.
    await client.turn(thread.id, "are you there");
    expect(row(thread.id)).toMatchObject({ projectOnly: true, status: "idle" });
    expect(await client.call("threads.setProjectOnly", { id: thread.id, on: false })).toBeNull();
    await client.until("the row", () => row(thread.id).projectOnly === undefined);
    await refuses(client.call("threads.setProjectOnly", { id: "nope", on: true }), "not_found", NO_THREAD);
  });

  test("threads.setPermission", async () => {
    const thread = await client.chat(host.work);
    for (const permission of ["read-only", "full-access", "auto"]) {
      await client.call("threads.setPermission", { id: thread.id, permission });
      await client.until("the row", () => row(thread.id).permission === permission);
    }
    await refuses(client.call("threads.setPermission", { id: thread.id, permission: "all" }), "bad_request", /^Bad parameters:/);
    await refuses(client.call("threads.setPermission", { id: "nope", permission: "auto" }), "not_found", NO_THREAD);
  });

  test("threads.setHarness hands the conversation over, with a notice", async () => {
    const thread = await client.chat(host.work);
    expect(await client.call("threads.setHarness", { id: thread.id, harness: "codex", model: "fake-fast", effort: "low" })).toBeNull();
    await client.until("the move", () => row(thread.id).harness === "codex" && row(thread.id).model === "fake-fast");
    await client.until("the notice", () => client.text(thread.id).includes("Handed off from Claude Code to Codex."));
    await client.turn(thread.id, "are you there");
    // With a warm cache the outgoing agent's own brief stands for the conversation.
    const seeded = host.prompts().at(-1)!.prompt;
    expect(seeded).toMatch(/^You are taking over work from a Claude Code session/);
    expect(seeded).toContain("Verified transfer from ");
    expect(seeded).toContain("User's next message:\nare you there");
  });

  test("threads.setHarness to the same harness only sets its options", async () => {
    const thread = await client.chat(host.work);
    await client.call("threads.setHarness", { id: thread.id, harness: "claude", model: "fake-fast" });
    await client.until("the row", () => row(thread.id).model === "fake-fast");
    expect(client.text(thread.id)).not.toContain("Handed off");
    await refuses(client.call("threads.setHarness", { id: thread.id, harness: "nope" }), "bad_request", /^Bad parameters:/);
    await refuses(client.call("threads.setHarness", { id: "nope", harness: "codex" }), "not_found", NO_THREAD);
  });
});

describe("usage limits", () => {
  /** A host whose agent can run out of usage, with a spent 5-hour window on record when `resetsAt` is given. */
  async function limited(resetsAt?: number) {
    const fresh = await Host.start();
    await fresh.kill();
    await fresh.boot({ env: { M4CODE_ACP_SERVER: pictureAgent(fresh) } });
    const c = await fresh.connect();
    if (resetsAt !== undefined) {
      fresh.db((db) => db.prepare("INSERT INTO usage_windows VALUES ('claude', 'five_hour', '5-hour', 100, ?, 300, ?)").run(resetsAt, Date.now()));
    }
    const thread = await c.create(fresh.work, { prompt: "exhaust it" });
    await c.until("limited", () => c.status(thread.id) === "limited");
    return { c, thread };
  }

  test("a turn that hits the limit leaves the session limited, and resumeAtReset is a switch", async () => {
    const resetsAt = Date.now() + 3_600_000;
    const { c, thread } = await limited(resetsAt);
    // The row published as the turn failed may not have it yet; a read does, once it is worked out.
    await eventually("the reset time", async () => (await c.call("threads.get", { id: thread.id })).summary.limitResetsAt === resetsAt);
    expect(await c.call("threads.resumeAtReset", { id: thread.id, on: true })).toBeNull();
    await c.until("resumes", () => c.threads[thread.id].resumes === true);
    await c.call("threads.resumeAtReset", { id: thread.id, on: false });
    await c.until("not resuming", () => !c.threads[thread.id].resumes);
  });

  test("resumeAtReset is refused while no reset time is known", async () => {
    const { c, thread } = await limited();
    await refuses(c.call("threads.resumeAtReset", { id: thread.id, on: true }), "bad_request", "The agent has not said when this limit resets.");
  });

  test("an agent's -32000 error asks to sign in, whatever its words", async () => {
    const thread = await client.create(host.work, { prompt: "hit the limit" });
    await client.until("failed", () => row(thread.id).status === "failed" && row(thread.id).statusReason?.startsWith("Authentication required: "));
  });

  test("resumeAtReset is refused outside a limit", async () => {
    const thread = await client.chat(host.work);
    await refuses(client.call("threads.resumeAtReset", { id: thread.id, on: true }), "bad_request", "This session is not at a usage limit.");
    await refuses(client.call("threads.resumeAtReset", { id: "nope", on: true }), "not_found", "That session does not exist.");
  });
});

describe("threads.triage", () => {
  test("starting a turn wakes a snoozed session and reopens a closed one", async () => {
    const thread = await client.chat(host.work);
    await triage(thread.id, "snooze", { until: Date.now() + 3_600_000 });
    await client.until("snoozed", () => row(thread.id).snoozedUntil !== null);
    await client.say(thread.id, "wake up");
    await client.until("awake", () => row(thread.id).snoozedUntil === null);
    await triage(thread.id, "close");
    await client.until("stopped", () => row(thread.id).status === "stopped");
    await client.say(thread.id, "reopen");
    await client.until("reopened", () => row(thread.id).closedAt === null);
  });

  test("pin and unpin, each clearing a dragged position", async () => {
    const thread = await client.chat(host.work);
    for (const action of ["pin", "unpin"]) {
      await triage(thread.id, "move", { position: 123 });
      await client.until("moved", () => row(thread.id).position === 123);
      await triage(thread.id, action);
      await client.until(action, () => row(thread.id).position === null && (row(thread.id).pinnedAt !== null) === (action === "pin"));
    }
  });

  test("snooze until a time, which undoes a close, and close undoes a snooze", async () => {
    const thread = await client.chat(host.work);
    const until = Date.now() + 3_600_000;
    await triage(thread.id, "close");
    await client.until("closed", () => row(thread.id).closedAt !== null);
    await triage(thread.id, "snooze", { until });
    await client.until("snoozed", () => row(thread.id).snoozedUntil === until && row(thread.id).closedAt === null);
    await triage(thread.id, "close");
    await client.until("closed again", () => row(thread.id).closedAt !== null && row(thread.id).snoozedUntil === null);
    await triage(thread.id, "reopen");
    await client.until("reopened", () => row(thread.id).closedAt === null);
    await triage(thread.id, "snooze", { until });
    await triage(thread.id, "unsnooze");
    await client.until("unsnoozed", () => row(thread.id).snoozedUntil === null);
  });

  test("a snooze that has passed wakes the session up", async () => {
    const thread = await client.chat(host.work);
    await triage(thread.id, "snooze", { until: Date.now() - 1 });
    await client.until("awake", () => row(thread.id).snoozedUntil === null);
  }, 90_000);

  test("read and unread", async () => {
    const thread = await client.chat(host.work);
    await triage(thread.id, "unread");
    await client.until("unread", () => row(thread.id).lastVisitedAt === 0);
    await triage(thread.id, "read");
    await client.until("read", () => row(thread.id).lastVisitedAt > 0);
  });

  test("refusals: missing values, unknown action, unknown thread", async () => {
    const thread = await client.chat(host.work);
    await refuses(triage(thread.id, "snooze"), "bad_request", "Snooze needs `until`.");
    await refuses(triage(thread.id, "move"), "bad_request", "Move needs `position`.");
    await refuses(triage(thread.id, "archive"), "bad_request", "Unknown triage action archive.");
    for (const action of ["pin", "close", "reopen"]) await refuses(triage("nope", action), "not_found", NO_THREAD);
  });
});

describe("interrupt and compact", () => {
  test("threads.interrupt stops the running turn", async () => {
    const thread = await client.create(host.work, { prompt: "slow one" });
    await client.until("ticking", () => client.text(thread.id).includes("tick 2"));
    expect(await client.call("threads.interrupt", { id: thread.id })).toBeNull();
    await client.until("idle", () => row(thread.id).status === "idle");
    expect(client.text(thread.id)).not.toContain("tick 20");
  });

  test("interrupting nothing, or nobody, is no error", async () => {
    const thread = await client.chat(host.work);
    expect(await client.call("threads.interrupt", { id: thread.id })).toBeNull();
    expect(await client.call("threads.interrupt", { id: "nope" })).toBeNull();
  });

  test("threads.compact runs the harness's compact command", async () => {
    const thread = await client.chat(host.work);
    expect(await client.call("threads.compact", { id: thread.id })).toBeNull();
    await eventually("the command", () => host.sent("/compact") > 0);
    await client.until("idle", () => row(thread.id).status === "idle" && client.entries[thread.id].some((e) => e.Notice?.event?.kind === "Compaction" && !e.Notice.event.active));
    await refuses(client.call("threads.compact", { id: "nope" }), "not_found", NO_THREAD);
  });
});

describe("GitHub items and linked sessions", () => {
  test("threads.attachGithub and detachGithub", async () => {
    const thread = await client.chat(host.work);
    await client.call("threads.attachGithub", { id: thread.id, repo: " o/r ", pull: false, number: 7, title: "Bug", state: "open" });
    await client.until("attached", () => state(thread.id).attachedGithub?.length === 1);
    expect(state(thread.id).attachedGithub[0]).toMatchObject({ repo: "o/r", pull: false, number: 7, title: "Bug" });
    await client.call("threads.attachGithub", { id: thread.id, repo: "  ", pull: true, number: 8 });
    await client.until("two", () => state(thread.id).attachedGithub.length === 2);
    expect(state(thread.id).attachedGithub.find((i: Json) => i.number === 8).repo ?? null).toBeNull();
    await client.call("threads.detachGithub", { id: thread.id, repo: "o/r", pull: false, number: 7 });
    await client.until("one left", () => state(thread.id).attachedGithub.length === 1);
    await refuses(client.call("threads.attachGithub", { id: "nope", pull: true, number: 1 }), "not_found", NO_THREAD);
    await refuses(client.call("threads.detachGithub", { id: "nope", pull: true, number: 1 }), "not_found", NO_THREAD);
    await refuses(client.call("threads.attachGithub", { id: thread.id, pull: true, number: -1 }), "bad_request", /^Bad parameters:/);
  });

  test("threads.linkSession links both ways, and unlinkSession both ways", async () => {
    const [a, b] = [await client.chat(host.work), await client.chat(host.work)];
    expect(await client.call("threads.linkSession", { id: a.id, targetId: b.id })).toBeNull();
    const linked = (id: string): string[] => state(id).linkedSessions ?? [];
    await client.until("both", () => linked(a.id).includes(b.id) && linked(b.id).includes(a.id));
    expect(await client.call("threads.unlinkSession", { id: b.id, targetId: a.id })).toBeNull();
    await client.until("neither", () => linked(a.id).length === 0 && linked(b.id).length === 0);
  });

  test("linking refuses itself and unknown sessions", async () => {
    const a = await client.chat(host.work);
    await refuses(client.call("threads.linkSession", { id: a.id, targetId: a.id }), "bad_request", "Cannot link a session to itself.");
    await refuses(client.call("threads.linkSession", { id: a.id, targetId: "nope" }), "not_found", NO_THREAD);
    await refuses(client.call("threads.linkSession", { id: "nope", targetId: a.id }), "not_found", NO_THREAD);
    await refuses(client.call("threads.unlinkSession", { id: "nope", targetId: a.id }), "not_found", NO_THREAD);
  });
});

describe("threads.rewind", () => {
  /** A session in its own repository: turn one said hello, turn two rewrote notes.txt. */
  async function rewindable() {
    const cwd = join(host.work, "rw" + Math.random().toString(36).slice(2, 8));
    mkdirSync(cwd);
    git(cwd, "init", "-q", "-b", "main");
    writeFileSync(join(cwd, "notes.txt"), "original\n");
    git(cwd, "add", "-A");
    git(cwd, "commit", "-qm", "first");
    const thread = await client.chat(cwd, "hello");
    await client.say(thread.id, "edit it", "edited");
    await client.until("two checkpoints", () => state(thread.id).checkpoints?.length === 2);
    return { cwd, thread };
  }

  test("cuts the conversation back and leaves the files when not asked", async () => {
    const { cwd, thread } = await rewindable();
    const mark = client.mark();
    expect(await client.call("threads.rewind", { id: thread.id, ordinal: 2, files: false })).toBeNull();
    await client.event("the cut", (e) => e.type === "truncate" && e.threadId === thread.id, mark);
    const detail = await client.call("threads.get", { id: thread.id });
    expect(users(detail.entries)).toEqual(["hello"]);
    await client.until("the checkpoint to go", () => state(thread.id).checkpoints.map((c: Json) => c.ordinal).join() === "1");
    expect(readFileSync(join(cwd, "notes.txt"), "utf8")).toBe("one\nTWO\nthree\n");
    await client.turn(thread.id, "after the cut");
  });

  test("restores the files when asked", async () => {
    const { cwd, thread } = await rewindable();
    writeFileSync(join(cwd, "later.txt"), "made since");
    await client.call("threads.rewind", { id: thread.id, ordinal: 2, files: true });
    expect(readFileSync(join(cwd, "notes.txt"), "utf8").replace(/\r\n/g, "\n")).toBe("original\n");
    expect(existsSync(join(cwd, "later.txt"))).toBe(false);
  });

  test("stops a running turn before putting files back", async () => {
    const { cwd, thread } = await rewindable();
    await client.busy(thread.id);
    await client.call("threads.rewind", { id: thread.id, ordinal: 2, files: true });
    await client.until("idle", () => row(thread.id).status === "idle" && state(thread.id).pending.length === 0);
    expect(readFileSync(join(cwd, "notes.txt"), "utf8").replace(/\r\n/g, "\n")).toBe("original\n");
  });

  test("works on a session whose agent is stopped", async () => {
    const fresh = await Host.start();
    let c = await fresh.connect();
    const thread = await c.chat(fresh.work);
    await c.say(thread.id, "second");
    await fresh.kill();
    await fresh.boot();
    c = await fresh.connect();
    await c.call("threads.get", { id: thread.id });
    await c.call("threads.rewind", { id: thread.id, ordinal: 2, files: false });
    expect(users((await c.call("threads.get", { id: thread.id })).entries)).toEqual(["hello"]);
    // The next agent is seeded with what is left of the conversation.
    await c.turn(thread.id, "resumed after the cut");
    const seeded = fresh.prompts().at(-1)!.prompt;
    expect(seeded).toContain("hello");
    expect(seeded).not.toContain("second");
  });

  test("checkpointFiles leaves out an untracked file nothing touched", async () => {
    const cwd = join(host.work, "untouched");
    mkdirSync(cwd);
    git(cwd, "init", "-q", "-b", "main");
    git(cwd, "commit", "-q", "--allow-empty", "-m", "first");
    writeFileSync(join(cwd, "always-there.txt"), "same\n");
    const thread = await client.chat(cwd);
    writeFileSync(join(cwd, "fresh.txt"), "new\n");
    expect(await client.call("git.checkpointFiles", { threadId: thread.id, ordinal: 1 })).toEqual(["fresh.txt"]);
  });

  test("refuses files from another checkout, changing nothing", async () => {
    const { cwd, thread } = await rewindable();
    const moved = await client.call("worktrees.switch", { threadId: thread.id, worktree: "elsewhere", base: "current", force: true });
    await client.say(thread.id, "moved over");
    const before = client.entries[thread.id].length;
    await refuses(client.call("threads.rewind", { id: thread.id, ordinal: 2, files: true }), "failed",
      `This checkpoint was made in ${cwd.replaceAll("\\", "/")}, and the session now works in ${moved.folder}. Switch back to restore its files, or rewind the conversation only.`)
      .catch(async () => {
        await refuses(client.call("threads.rewind", { id: thread.id, ordinal: 2, files: true }), "failed",
          `This checkpoint was made in ${cwd}, and the session now works in ${moved.folder}. Switch back to restore its files, or rewind the conversation only.`);
      });
    expect((await client.call("threads.get", { id: thread.id })).entries.length).toBe(before);
  });

  test("an unknown checkpoint or thread is not found", async () => {
    const thread = await client.chat(host.work);
    await refuses(client.call("threads.rewind", { id: thread.id, ordinal: 9, files: false }), "not_found", "No such checkpoint.");
    await refuses(client.call("threads.rewind", { id: "nope", ordinal: 1, files: false }), "not_found", NO_THREAD);
  });
});

describe("threads.fork", () => {
  test("copies the conversation up to the entry, with the source's options", async () => {
    const thread = await client.chat(host.work, "first", { model: "fake-fast", effort: "low", permission: "read-only" });
    await client.say(thread.id, "second");
    const source = await client.call("threads.get", { id: thread.id });
    const at = source.entries.findIndex((e: Json) => e.Agent === "ok: first");
    const fork = await client.call("threads.fork", { id: thread.id, entryIndex: at });
    expect(fork).toMatchObject({ title: `${source.summary.title} (fork)`, harness: "claude", model: "fake-fast", effort: "low", permission: "read-only", cwd: host.work });
    const copy = await client.call("threads.get", { id: fork.id });
    expect(copy.entries).toEqual(source.entries.slice(0, at + 1));
    await client.turn(fork.id, "from the fork");
    const seeded = host.prompts().find((p) => p.prompt.includes("from the fork"))!.prompt;
    expect(seeded).toContain("first");
    expect(seeded).not.toContain("second");
  });

  test("an index past the end keeps everything, and an unknown thread is not found", async () => {
    const thread = await client.chat(host.work);
    const source = await client.call("threads.get", { id: thread.id });
    const fork = await client.call("threads.fork", { id: thread.id, entryIndex: 1000 });
    expect((await client.call("threads.get", { id: fork.id })).entries).toEqual(source.entries);
    await refuses(client.call("threads.fork", { id: "nope", entryIndex: 0 }), "not_found", NO_THREAD);
  });
});

describe("threads.continueFresh (not in CONTRACT.md)", () => {
  test("starts a linked session from a brief of this one", async () => {
    const thread = await client.chat(host.work);
    const fresh = await client.call("threads.continueFresh", { id: thread.id });
    expect(fresh.id).not.toBe(thread.id);
    expect(fresh.harness).toBe("claude");
    await client.call("threads.get", { id: fresh.id });
    await client.until("linked", () => state(fresh.id)?.linkedSessions?.includes(thread.id));
    await refuses(client.call("threads.continueFresh", { id: "nope" }), "not_found", NO_THREAD);
  });
});

describe("closing a session and its worktree", () => {
  test("keeps a merged worktree whose ignored file exists nowhere else", async () => {
    const cwd = join(host.work, "keep-env");
    mkdirSync(cwd);
    git(cwd, "init", "-q", "-b", "main");
    writeFileSync(join(cwd, ".gitignore"), ".env.local\n");
    git(cwd, "add", "-A");
    git(cwd, "commit", "-qm", "first");
    const thread = await client.chat(cwd, "hello", { worktreeName: "has-env" });
    writeFileSync(join(thread.cwd, ".env.local"), "SECRET=1\n");
    await triage(thread.id, "close");
    await client.until("stopped", () => row(thread.id).status === "stopped");
    // A second session's whole close-and-remove happens after it, so the first one's has had its turn.
    const other = await client.chat(cwd, "hello", { worktreeName: "no-env" });
    await triage(other.id, "close");
    await client.until("the other worktree to go", () => row(other.id).worktree === null);
    expect(readFileSync(join(thread.cwd, ".env.local"), "utf8")).toBe("SECRET=1\n");
    expect(row(thread.id).worktree).toBe(thread.cwd);
  });
});

describe("threads.toolImage", () => {
  async function withPicture(lazyImages: boolean) {
    const fresh = await Host.start();
    await fresh.kill();
    await fresh.boot({ env: { M4CODE_ACP_SERVER: pictureAgent(fresh) } });
    const c = await fresh.connect({ lazyImages });
    const thread = await c.create(fresh.work, { prompt: "take a picture" });
    await c.replied(thread.id, "ok: take a picture");
    const tool = c.entries[thread.id].find((e) => e.Tool?.id === "shot").Tool;
    return { c, thread, tool };
  }
  const image = (tool: Json) => tool.content.find((part: Json) => JSON.stringify(part).includes("image/png"));

  test("with lazyImages, pictures arrive empty and are asked for one by one", async () => {
    const { c, thread, tool } = await withPicture(true);
    expect(JSON.stringify(image(tool))).not.toContain("aGVsbG8=");
    const detail = await c.call("threads.get", { id: thread.id });
    expect(JSON.stringify(detail.entries)).not.toContain("aGVsbG8=");
    const part = tool.content.indexOf(image(tool));
    expect(await c.call("threads.toolImage", { id: thread.id, toolId: "shot", part })).toBe("aGVsbG8=");
    await refuses(c.call("threads.toolImage", { id: thread.id, toolId: "shot", part: 0 }), "not_found", "No such picture.");
    await refuses(c.call("threads.toolImage", { id: thread.id, toolId: "shot", part: 9 }), "not_found", "No such picture.");
    await refuses(c.call("threads.toolImage", { id: thread.id, toolId: "nope", part }), "not_found", "No such picture.");
  });

  test("without it, pictures arrive with their data", async () => {
    const { tool } = await withPicture(false);
    expect(JSON.stringify(image(tool))).toContain("aGVsbG8=");
  });
});

describe("projects", () => {
  test("projects.add answers the project, named after the folder, and tells everyone", async () => {
    const path = outsideDir();
    const mark = client.mark();
    const project = await client.call("projects.add", { path });
    expect(project).toMatchObject({ path, name: basename(path), trusted: true, branch: null });
    const event = await client.event("the list", (e) => e.type === "projects", mark);
    expect(event.projects.map((p: Json) => p.id)).toContain(project.id);
    expect((await client.call("projects.add", { path })).id).toBe(project.id);
  });

  test("projects.update renames and distrusts; projects.remove drops it", async () => {
    const project = await client.call("projects.add", { path: outsideDir() });
    const listed = async () => (await host.connect()).welcome.projects.find((p: Json) => p.id === project.id);
    expect(await client.call("projects.update", { id: project.id, name: "renamed", trusted: false })).toBeNull();
    expect(await listed()).toMatchObject({ name: "renamed", trusted: false });
    expect(await client.call("projects.remove", { id: project.id })).toBeNull();
    expect(await listed()).toBeUndefined();
    expect(await client.call("projects.remove", { id: "nope" })).toBeNull();
    expect(await client.call("projects.update", { id: "nope", name: "x" })).toBeNull();
  });

  test("projects.add refuses what is no usable folder", async () => {
    await refuses(client.call("projects.add", { path: join(host.work, "no", "where") }), "not_found", `${join(host.work, "no", "where")} does not exist.`);
    await refuses(client.call("projects.add", { path: process.platform === "win32" ? "C:\\" : "/" }), "bad_request", /is a system folder/);
    await refuses(client.call("projects.add", {}), "bad_request", /^Bad parameters: missing field `path`/);
  });
});

describe("a session with no project", () => {
  test("threads.setProject moves it into one, and its agent goes on there", async () => {
    const chat = await create({ cwd: null, prompt: "just talking" });
    expect(chat.projectId).toBeNull();
    expect(chat.cwd).toContain(join("chats", chat.id));
    await client.call("threads.get", { id: chat.id });
    await client.replied(chat.id, "ok: just talking");
    await client.until("its turn to end", () => row(chat.id)?.status === "idle");
    const project = await client.call("projects.add", { path: host.work });
    expect(await client.call("threads.setProject", { id: chat.id, projectId: project.id })).toBeNull();
    await client.until("moved", () => row(chat.id)?.projectId === project.id && row(chat.id)?.cwd === host.work);
    await client.turn(chat.id, "and here");
    const detail = await client.call("threads.get", { id: chat.id });
    expect(users(detail.entries)).toEqual(["just talking", "and here"]);
    expect(detail.entries.filter((entry: Json) => entry.WorkspaceBoundary)).toEqual([{ WorkspaceBoundary: chat.cwd }]);
    await refuses(client.call("threads.setProject", { id: chat.id, projectId: "nope" }), "not_found", /project/i);
  });
});
