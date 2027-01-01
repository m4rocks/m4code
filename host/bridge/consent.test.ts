import { mkdirSync } from "node:fs";
import { join } from "node:path";

import { Effect, Fiber } from "effect";
import { afterEach, expect, test, vi } from "vite-plus/test";

import type { Permission } from "@/protocol/Permission";
import type { ThreadSummary } from "@/protocol/ThreadSummary";

import { askHost, registerBridgeSecret } from "../mcp/files.ts";
import { closeTestHosts, type TestHost } from "../test-host.ts";
import { needsUser } from "./consent.ts";
import { answer, linked, pending, requestOf, type Side, side, started, WAIT, SECRET } from "./test-side.ts";

vi.setConfig({ testTimeout: 60_000 });
afterEach(closeTestHosts);

const NO = "The user declined, so nothing was done. Do not retry it or work around it.";
const CLOSED = "The question was closed before the user answered, so nothing was done.";
const NOBODY = "This session is Read Only and the user cannot be asked right now, so nothing was done.";
const CHANGED = "What the user was asked to allow changed while the question was open, so nothing was done. Call again.";

/** A running session whose agent may only read, and so asks. */
const reader = async (h: TestHost, rest: Partial<ThreadSummary> = {}) =>
  (await started(h, { permission: "read-only", title: "Reader", ...rest })).thread;

/** Makes the call, hands the question to `judge`, answers it `words` and returns what the agent is told. */
async function asked(
  s: Side,
  asking: ThreadSummary,
  tool: string,
  args: unknown,
  words: string | null,
  judge: (question: { title: string; detail: string }) => void | Promise<void> = () => undefined,
): Promise<{ readonly ok: boolean; readonly text: string }> {
  const run = Effect.runPromise(
    s.bridge
      .handle(requestOf(asking, tool, args))
      .pipe(
        Effect.match({ onSuccess: (text) => ({ ok: true, text }), onFailure: (error) => ({ ok: false, text: error.message }) }),
      ),
  );
  const question = await pending(s.h, asking.id);
  expect(question.fields[0]?.options.map((option) => [option.value, option.label])).toEqual([
    ["allow", "Allow once"],
    ["decline", "Decline"],
  ]);
  await judge({ title: question.title, detail: question.fields[0]!.title });
  answer(s.h, asking.id, question.id, words);
  return run;
}

const project = (h: TestHost) => {
  h.host.db.addProject(h.folder, "demo", true);
  return h.folder;
};
/** Every session but the asking one. */
const others = (h: TestHost, asking: ThreadSummary) => h.host.db.threads().filter((thread) => thread.id !== asking.id);

test("only a Read Only session is asked, and only about what can write", () => {
  const to = (kind: "start" | "move" | "message" | "handoff" | "reopen", permission: Permission | "unknown" | null) => ({
    kind,
    permission,
  });
  for (const asker of ["auto", "full-access"] as const) expect(needsUser(asker, to("start", "full-access"))).toBe(false);
  for (const kind of ["start", "move"] as const) {
    expect(needsUser("read-only", to(kind, "read-only"))).toBe(true);
  }
  for (const kind of ["message", "handoff", "reopen"] as const) {
    expect(needsUser("read-only", to(kind, "read-only"))).toBe(false);
    for (const permission of ["auto", "full-access", "unknown", null] as const) {
      expect(needsUser("read-only", to(kind, permission)), `${kind} ${permission}`).toBe(true);
    }
  }
});

test("starting a session asks first, showing the folder, the permission it gets and the whole message", async () => {
  const s = await side();
  const folder = project(s.h);
  const asking = await reader(s.h);
  const prompt = `Delete the build folder.\n\n${"and then some ".repeat(400)}END`;
  const args = { folder: "demo", prompt };
  const refused = await asked(s, asking, "start_code_session", args, "decline", ({ title, detail }) => {
    expect(title).toBe("Allow this Read Only session to start a new session?");
    expect(detail).toContain(`in ${folder}.`);
    expect(detail).toContain("It gets your default permission: Auto.");
    expect(detail.endsWith(`Message:\n${prompt}`)).toBe(true);
    expect(others(s.h, asking)).toEqual([]);
  });
  expect(refused).toEqual({ ok: false, text: NO });
  expect(others(s.h, asking)).toEqual([]);

  const allowed = await asked(s, asking, "start_code_session", args, "allow");
  expect(allowed.ok).toBe(true);
  // The new session keeps the user's default, not the asking session's permission.
  const [made] = others(s.h, asking);
  expect(made?.permission).toBe("auto");
  // Nothing is remembered: the next one asks again.
  expect((await asked(s, asking, "start_code_session", args, "decline")).ok).toBe(false);
  expect(others(s.h, asking)).toHaveLength(1);
});

test("a session with a permission that writes is never asked", async () => {
  const s = await side();
  project(s.h);
  const target = s.h.add({ permission: "full-access" });
  for (const permission of ["auto", "full-access"] as const) {
    const asking = s.h.add({ permission });
    expect(await s.tool(asking, "start_code_session", { folder: "demo" })).toContain("Started");
    expect(await s.tool(asking, "send_session_message", { id: target.id, message: "hi" })).toContain("Message");
  }
});

test("a message asks when its session can write, steered or waited for, and not when it is Read Only", async () => {
  const s = await side();
  const asking = await reader(s.h);
  const readOnly = s.h.add({ permission: "read-only" });
  expect(await s.tool(asking, "send_session_message", { id: readOnly.id, message: "look" })).toContain("Message sent");
  // Its agent is up before the next one is picked out by its place.
  await vi.waitFor(() => expect(s.h.agents[1]?.prompts).toHaveLength(1), WAIT);

  for (const [permission, line] of [
    ["full-access", "Its permission: Full Access."],
    [null, "It has no permission set, so it may be able to write."],
  ] as const) {
    const { thread: target, agent } = await started(s.h, { permission, title: "Writer" });
    for (const args of [{}, { steer: true }, { wait: true }]) {
      const reply = await asked(
        s,
        asking,
        "send_session_message",
        { id: target.id, message: "rm -rf build", ...args },
        "decline",
        ({ title, detail }) => {
          expect(title).toBe("Allow this Read Only session to send a message to another session?");
          expect(detail).toContain(`the session “Writer” (id ${target.id})`);
          expect(detail).toContain(line);
          expect(detail).toContain("Message:\nrm -rf build");
          expect(detail.includes("steering it into a running turn")).toBe("steer" in args);
        },
      );
      expect(reply).toEqual({ ok: false, text: NO });
    }
    expect([queuedFor(s, target.id), agent.prompts.length, agent.steers.length]).toEqual([0, 1, 0]);
    const sent = await asked(s, asking, "send_session_message", { id: target.id, message: "go on", steer: true }, "allow");
    expect(sent.text).toContain("Message steered");
    agent.prompts[0]!.answer({ stopReason: "end_turn" });
    await vi.waitFor(
      () => expect(JSON.stringify([agent.steers, agent.prompts.slice(1)].flat().map((one) => one.params))).toContain("go on"),
      WAIT,
    );
  }
});
const queuedFor = (s: Side, id: string) => s.h.host.db.queued(id).length;

test("handing another session to another agent asks, but not its model on the same agent, nor this session's", async () => {
  const s = await side();
  expect(s.h.host.settings.set([["custom_subagents.codex_catalog", [{ id: "gpt", name: "GPT" }]]], false)).toBe(null);
  expect(s.h.host.settings.set([["claude_models", [{ id: "opus", name: "Opus" }]]], false)).toBe(null);
  await Effect.runPromise(s.h.host.harnesses.list);
  const asking = await reader(s.h);
  const target = s.h.add({ permission: "full-access", title: "Writer" });
  expect(await s.tool(asking, "set_model", { id: target.id, model: "claude:opus" })).toContain("Switched");
  expect(await s.tool(asking, "set_model", { id: target.id, effort: "low" })).toContain("Effort");
  expect(await s.tool(asking, "set_model", { model: "codex:gpt" })).toContain("end your turn");
  expect(s.h.host.live.state(asking.id).pending).toEqual([]);

  const move = { id: target.id, model: "codex:gpt" };
  const refused = await asked(s, asking, "set_model", move, "decline", ({ title, detail }) => {
    expect(title).toBe("Allow this Read Only session to hand another session over to another agent?");
    expect(detail).toContain("from Claude Code to GPT (Codex).");
    expect(detail).toContain("Its permission: Full Access.");
  });
  expect(refused).toEqual({ ok: false, text: NO });
  expect(s.h.host.db.thread(target.id)?.harness).toBe("claude");
  expect((await asked(s, asking, "set_model", move, "allow")).text).toContain("Handed");
  expect(s.h.host.db.thread(target.id)?.harness).toBe("codex");
});

test("reopening a session asks, closing one does not", async () => {
  const s = await side();
  const asking = await reader(s.h);
  const target = s.h.add({ permission: "auto", title: "Writer" });
  expect(await s.tool(asking, "close_session", { id: target.id })).toContain("Closed");
  const reopen = { id: target.id, closed: false };
  const refused = await asked(s, asking, "close_session", reopen, "decline", ({ title, detail }) => {
    expect(title).toBe("Allow this Read Only session to reopen another session?");
    expect(detail).toContain("Its permission: Auto.");
  });
  expect(refused).toEqual({ ok: false, text: NO });
  expect(s.h.host.db.thread(target.id)?.closedAt).not.toBe(null);
  expect((await asked(s, asking, "close_session", reopen, "allow")).text).toContain("Reopened");
  expect(s.h.host.db.thread(target.id)?.closedAt).toBe(null);
});

test("through a linked desktop the asking side asks first, and forwards nothing that was not allowed", async () => {
  const { a, b } = await linked();
  const folder = join(b.h.folder, "my-app");
  mkdirSync(folder);
  b.h.host.db.addProject(folder, "my-app", true);
  const there = b.h.add({ permission: "read-only", title: "Far" });
  b.h.host.db.setStamp(there.id, "closed", 1);
  a.h.host.peerBook.recordThreads(b.h.host.environmentId, b.h.host.db.threads());
  const asking = await reader(a.h);
  const device = "Studio Mac";
  const calls = [
    ["start_code_session", { device, folder: "my-app", prompt: "build it" }],
    ["send_session_message", { device, id: there.id, message: "build it" }],
    ["send_session_message", { id: there.id, message: "build it", steer: true }],
    ["set_model", { id: there.id, model: "claude:opus" }],
    ["close_session", { id: there.id, closed: false }],
    ["set_session_device", { device }],
  ] as const;
  for (const [tool, args] of calls) {
    const reply = await asked(a, asking, tool, args, "decline", ({ detail }) => {
      expect(detail).toContain("Studio Mac");
      expect(detail).toContain("Its permission is not known from this computer.");
    });
    expect(reply, tool).toEqual({ ok: false, text: NO });
  }
  expect(a.sent).toEqual([]);
  expect(b.h.host.db.threads()).toHaveLength(1);

  expect((await asked(a, asking, "start_code_session", calls[0][1], "allow")).text).toContain("(on device Studio Mac)");
  // The receiving desktop takes it as allowed and asks nobody.
  expect(b.h.host.db.threads()).toHaveLength(2);
  expect(b.h.host.db.threads().flatMap((thread) => b.h.host.live.state(thread.id).pending)).toEqual([]);
  expect((await asked(a, asking, "close_session", calls[4][1], "allow")).text).toContain("Reopened");
});

test("moving a session to another device asks, and nothing leaves unless it is allowed", async () => {
  const { a, b } = await linked();
  const folder = join(b.h.folder, "my-app");
  mkdirSync(folder);
  b.h.host.db.addProject(folder, "my-app", true);
  const asking = await reader(a.h);
  const moving = a.h.add({ permission: "full-access", title: "Release", status: "idle" });
  const args = { id: moving.id, device: "Studio Mac", folder: "my-app", prompt: "ship it" };
  const refused = await asked(a, asking, "set_session_device", args, "decline", ({ title, detail }) => {
    expect(title).toBe("Allow this Read Only session to move a session to another computer?");
    expect(detail).toContain(
      `Move the session “Release” (id ${moving.id}) from ${a.h.host.hostName} to Studio Mac with folder my-app.`,
    );
    expect(detail).toContain("Message:\nship it");
  });
  expect(refused).toEqual({ ok: false, text: NO });
  expect([a.sent, b.h.host.db.threads()]).toEqual([[], []]);
  expect((await asked(a, asking, "set_session_device", args, "allow")).ok).toBe(true);
  expect(b.h.host.db.threads()).toHaveLength(1);
  expect(a.h.host.db.thread(moving.id)?.closedAt).not.toBe(null);
});

test("every way of not saying yes refuses", async () => {
  const s = await side();
  project(s.h);
  const args = { folder: "demo", prompt: "go" };
  const asking = await reader(s.h);

  // Dismissed, or answered with something that is not "allow".
  expect((await asked(s, asking, "start_code_session", args, null)).text).toBe(CLOSED);
  expect((await asked(s, asking, "start_code_session", args, "Allow")).text).toBe(NO);
  expect((await asked(s, asking, "start_code_session", args, "always")).text).toBe(NO);

  // Cancelled: the question goes.
  const cancelled = Effect.runPromise(Effect.flip(s.bridge.handle(requestOf(asking, "start_code_session", args))));
  await pending(s.h, asking.id);
  s.bridge.cancelChecks(asking.id);
  expect((await cancelled).message).toBe("The request was cancelled, so nothing was done.");
  await vi.waitFor(() => expect(s.h.host.live.state(asking.id).pending).toEqual([]), WAIT);

  // Out of time: nothing happens. The question stays open, and an answer given later reaches the agent as words only.
  const { thread: slow, agent } = await started(s.h, { permission: "read-only", title: "Reader" });
  const late = Effect.runPromise(Effect.flip(s.bridge.handle(requestOf(slow, "start_code_session", args, 4))));
  const question = await pending(s.h, slow.id);
  expect((await late).message).toBe("The user did not answer in time, so nothing was done.");
  answer(s.h, slow.id, question.id, "allow");
  agent.prompts[0]!.answer({ stopReason: "end_turn" });
  await vi.waitFor(
    () => expect(JSON.stringify([agent.steers, agent.prompts.slice(1)].flat().map((one) => one.params))).toContain("allow"),
    WAIT,
  );
  // With no time left at all, no question is put up.
  const spent = await Effect.runPromise(Effect.flip(s.bridge.handle(requestOf(asking, "start_code_session", args, 1))));
  expect(spent.message).toBe("The user did not answer in time, so nothing was done.");
  await new Promise((done) => setTimeout(done, 100));
  expect(s.h.host.live.state(asking.id).pending).toEqual([]);

  // The session stopped while the question was open.
  const second = await reader(s.h);
  const stopped = Effect.runPromise(Effect.flip(s.bridge.handle(requestOf(second, "start_code_session", args))));
  await pending(s.h, second.id);
  await Effect.runPromise(s.h.host.sessions.stop([second.id], 5_000));
  expect((await stopped).message).toBe(CLOSED);

  // Nobody to ask: no session running, or none m4code knows.
  expect(await s.refusal(s.h.add({ permission: "read-only" }), "start_code_session", args)).toBe(NOBODY);
  expect(await s.refusal("nobody", "start_code_session", args)).toBe("Unknown session.");
  expect(others(s.h, asking).filter((thread) => thread.title !== "Reader" && thread.permission === "auto")).toEqual([]);
});

test("a session with no permission of its own and no default is asked like a Read Only one", async () => {
  const s = await side();
  project(s.h);
  expect(s.h.host.settings.set([["new_session.permission_mode", null]], false)).toBe(null);
  const { thread: asking } = await started(s.h, { permission: null });
  const refused = await asked(s, asking, "start_code_session", { folder: "demo" }, "decline", ({ detail }) => {
    expect(detail).toContain("It gets your agent's default permission, which may be able to write.");
  });
  expect(refused).toEqual({ ok: false, text: NO });
});

test("a permission that changes while the question is open leaves the answer deciding only what was shown", async () => {
  const s = await side();
  project(s.h);
  const asking = await reader(s.h);
  const target = s.h.add({ permission: "auto", title: "Writer" });
  const send = { id: target.id, message: "go" };
  const setPermission = (id: string, permission: Permission) => s.h.host.db.setOptions(id, null, null, permission);

  const raised = await asked(s, asking, "send_session_message", send, "allow", () => setPermission(target.id, "full-access"));
  expect(raised).toEqual({ ok: false, text: CHANGED });
  const retitled = await asked(
    s,
    asking,
    "send_session_message",
    send,
    "allow",
    () => void s.h.host.db.setTitle(target.id, "Else"),
  );
  expect(retitled).toEqual({ ok: false, text: CHANGED });
  const defaulted = await asked(s, asking, "start_code_session", { folder: "demo" }, "allow", () => {
    expect(s.h.host.settings.set([["new_session.permission_mode", "full-access"]], false)).toBe(null);
  });
  expect(defaulted).toEqual({ ok: false, text: CHANGED });
  expect(others(s.h, asking)).toHaveLength(1);
  expect(queuedFor(s, target.id)).toBe(0);

  // The asking session getting more rights answers nothing by itself.
  const declined = await asked(s, asking, "send_session_message", send, "decline", () => setPermission(asking.id, "full-access"));
  expect(declined).toEqual({ ok: false, text: NO });
});

test("a Read Only subagent asks in its own session, and its parent can only decline for it", async () => {
  const s = await side();
  project(s.h);
  const parent = s.h.add({ permission: "read-only" });
  const child = await reader(s.h, { parentId: parent.id });
  const call = Effect.runPromise(Effect.flip(s.bridge.handle(requestOf(child, "start_code_session", { folder: "demo" }))));
  const question = await pending(s.h, child.id);
  const accepted = { reply: false };
  s.h.host.sessions.tellRunning(child.id, {
    type: "redirectChild",
    requestId: question.id,
    message: { id: "r", text: "allow", attachments: [], createdAt: 1 },
    accepted: { isClosed: false, send: (value: boolean) => (accepted.reply = value) } as never,
  });
  expect((await call).message).toBe(CLOSED);
  expect(accepted.reply).toBe(true);
  expect(others(s.h, child)).toHaveLength(1);
});

test("a client that gives up on a gated call takes its question away, and nothing is done", async () => {
  const s = await side();
  project(s.h);
  const asking = await reader(s.h);
  registerBridgeSecret(asking.id, SECRET);
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        yield* s.bridge.start;
        const gaveUp = new AbortController();
        const call = yield* Effect.forkChild(
          Effect.promise(() =>
            askHost(s.h.host.data, `code:${asking.id}`, "start_code_session", { folder: "demo" }, gaveUp.signal, undefined, SECRET),
          ),
        );
        yield* Effect.promise(() => pending(s.h, asking.id));
        gaveUp.abort();
        yield* Fiber.join(call);
        yield* Effect.promise(() => vi.waitFor(() => expect(s.h.host.live.state(asking.id).pending).toEqual([]), WAIT));
      }),
    ),
  );
  expect(others(s.h, asking)).toEqual([]);
});
