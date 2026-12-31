import { randomUUID } from "node:crypto";
import { Effect } from "effect";
import { afterEach, beforeAll, expect, it } from "vite-plus/test";

import type { Permission } from "@/protocol/Permission";
import { OneShot } from "../../base/one-shot.ts";
import { makeBench, testAdapter, warmBench, WARM_BENCH_TIMEOUT } from "../bench.ts";

const benches: ReturnType<typeof makeBench>[] = [];
beforeAll(warmBench, WARM_BENCH_TIMEOUT);
const bench = () => {
  const b = makeBench(testAdapter("claude", {}, { liveSteering: () => "followUp" }));
  benches.push(b);
  return b;
};
afterEach(async () => {
  for (const b of benches.splice(0)) await b.close();
});
const options = (kinds: string[]) => kinds.map((kind) => ({ optionId: `opt-${kind}`, name: kind, kind }));

// session.rs:4128: full access handles ordinary permissions, but mode switches remain manual.
it.each([
  ["execute", true],
  ["read", true],
  ["switch_mode", false],
] as const)("full access permission kind=%s", async (kind, automatic) => {
  const b = bench();
  const t = b.add({ permission: "full-access" });
  b.send(t.id, "go");
  await b.settle();
  b.agent.emit({
    type: "permission",
    id: 43,
    params: { sessionId: "s1", toolCall: { title: "Outside path", kind }, options: options(["allow_once", "reject_once"]) },
  });
  await b.settle();
  if (automatic)
    expect(b.agent.answered).toEqual([{ id: 43, result: { outcome: { outcome: "selected", optionId: "opt-allow_once" } } }]);
  else {
    expect(b.agent.answered).toEqual([]);
    expect(b.status(t.id)).toBe("needsYou");
  }
});

// session.rs:4386: an unanswered ACP request is settled when its turn ends.
it("ending a turn cancels its open agent request", async () => {
  const b = bench();
  const t = b.add({ permission: "auto" });
  b.send(t.id, "go");
  await b.settle();
  b.agent.emit({
    type: "permission",
    id: 12,
    params: { sessionId: "s1", toolCall: { title: "Count files", kind: "execute" }, options: [] },
  });
  await b.settle();
  expect(b.status(t.id)).toBe("needsYou");
  b.agent.prompts[0]?.answer({ stopReason: "end_turn" });
  await b.settle();
  expect(b.agent.answered).toEqual([{ id: 12, result: { outcome: { outcome: "cancelled" } } }]);
  expect((await Effect.runPromise(b.session(t.id).snapshot))?.state.pending).toEqual([]);
});

// session.rs:4499: parent guidance never grants permission or saves a persistent rejection.
it.each([true, false])("redirect chooses reject_once only, available=%s", async (once) => {
  const b = bench();
  const t = b.add({ permission: "auto" });
  b.send(t.id, "review");
  await b.settle();
  b.agent.emit({
    type: "permission",
    id: 12,
    params: {
      sessionId: "s1",
      toolCall: { title: "Count files", kind: "execute" },
      options: options(["allow_once", "allow_always", "reject_always", ...(once ? ["reject_once"] : [])]),
    },
  });
  await b.settle();
  const pending = (await Effect.runPromise(b.session(t.id).snapshot))?.state.pending[0];
  expect(pending).toBeDefined();
  const accepted = new OneShot<boolean>();
  b.session(t.id).send({
    type: "redirectChild",
    requestId: pending?.id ?? "",
    message: { id: randomUUID(), text: "Use the available file list.", createdAt: 0, attachments: [] },
    accepted,
  });
  await b.settle();
  expect(await Effect.runPromise(accepted.wait)).toBe(true);
  expect(b.agent.answered).toEqual([
    { id: 12, result: { outcome: once ? { outcome: "selected", optionId: "opt-reject_once" } : { outcome: "cancelled" } } },
  ]);
  expect(b.db.queued(t.id)).toMatchObject([{ text: "Use the available file list." }]);
  const stale = new OneShot<boolean>();
  b.session(t.id).send({
    type: "redirectChild",
    requestId: pending?.id ?? "",
    message: { id: randomUUID(), text: "duplicate", createdAt: 0, attachments: [] },
    accepted: stale,
  });
  await b.settle();
  expect(await Effect.runPromise(stale.wait)).toBe(false);
  expect(b.db.queued(t.id)).toHaveLength(1);
});

// session.rs:4073: read-only delegated workers decline permission prompts without cancelling or entering needsYou.
it.each([false, true])("read-only worker avoids a cancellation option=%s", async (cancelNamed) => {
  const b = bench();
  const t = b.add({ permission: "read-only" satisfies Permission });
  b.db.setThreadMeta(t.id, { mcpProfile: "readonly_worker" });
  b.send(t.id, "review diff");
  await b.settle();
  b.agent.emit({
    type: "permission",
    id: 41,
    params: {
      sessionId: "s1",
      toolCall: { title: "git diff", kind: "execute" },
      options: cancelNamed
        ? [
            { optionId: "cancel", kind: "reject_once", name: "Cancel" },
            { optionId: "decline", kind: "reject_once", name: "Decline" },
          ]
        : options(["allow_once", "reject_always", "reject_once"]),
    },
  });
  await b.settle();
  expect(b.db.thread(t.id)?.status).toBe("working");
  expect(b.agent.answered).toEqual([
    { id: 41, result: { outcome: { outcome: "selected", optionId: cancelNamed ? "decline" : "opt-reject_once" } } },
  ]);
  expect(b.agent.cancels).toBe(0);
});

// session.rs:4512: guidance declines a question and waits for the current turn.
it("redirect declines a question and queues guidance", async () => {
  const b = bench();
  const t = b.add();
  b.send(t.id, "review");
  await b.settle();
  b.session(t.id).send({
    type: "ask",
    shown: { kind: "question", id: "request-1", title: "Which folder?", fields: [] },
    asker: { kind: "message" },
  });
  await b.settle();
  const accepted = new OneShot<boolean>();
  b.session(t.id).send({
    type: "redirectChild",
    requestId: "request-1",
    message: { id: randomUUID(), text: "Use the available file list.", createdAt: 0, attachments: [] },
    accepted,
  });
  await b.settle();
  expect(await Effect.runPromise(accepted.wait)).toBe(true);
  expect((await Effect.runPromise(b.session(t.id).snapshot))?.state.pending).toEqual([]);
  expect(b.db.queued(t.id)).toMatchObject([{ text: "Use the available file list." }]);
});

// A user message dismisses every open question, but leaves permissions and lasting approvals in place.
it("a user message dismisses pending questions but keeps permissions", async () => {
  const b = bench();
  const t = b.add({ permission: "auto" });
  b.send(t.id, "review");
  await b.settle();

  b.agent.emit({
    type: "elicitation",
    id: 31,
    params: {
      sessionId: "s1",
      mode: "form",
      message: "Which file?",
      requestedSchema: {
        type: "object",
        properties: { file: { type: "string", enum: ["a.ts"] } },
        required: ["file"],
      },
    },
  });
  const toolReply = new OneShot<Readonly<Record<string, unknown>>>();
  const shownOf = (id: string, title: string) => ({
    kind: "question" as const,
    id,
    title,
    fields: [
      {
        title,
        field: "answer",
        kind: "Choice" as const,
        options: [{ value: "A", label: "A", description: null }],
        note: { field: "other", value: null },
      },
    ],
  });
  b.session(t.id).send({ type: "ask", shown: shownOf("tool-q", "Pick one"), asker: { kind: "tool", reply: toolReply } });
  b.session(t.id).send({ type: "ask", shown: shownOf("later-q", "Later?"), asker: { kind: "message" } });
  const lastingReply = new OneShot<Readonly<Record<string, unknown>>>();
  b.session(t.id).send({
    type: "ask",
    shown: shownOf("lasting-q", "Always allow?"),
    asker: { kind: "tool", reply: lastingReply, lasting: true },
  });
  b.agent.emit({
    type: "permission",
    id: 32,
    params: {
      sessionId: "s1",
      toolCall: { title: "Count files", kind: "execute" },
      options: options(["allow_once", "reject_once"]),
    },
  });
  await b.settle();
  const before = (await Effect.runPromise(b.session(t.id).snapshot))?.state.pending ?? [];
  expect(before).toHaveLength(5);

  b.send(t.id, "move on");
  await b.settle();

  expect(b.agent.answered).toEqual([{ id: 31, result: { action: "cancel" } }]);
  expect(await Effect.runPromise(toolReply.wait)).toBeNull();
  const after = (await Effect.runPromise(b.session(t.id).snapshot))?.state.pending ?? [];
  expect(after).toHaveLength(2);
  expect(after.find((request) => request.kind === "permission")?.title).toBe("Count files");
  expect(after.some((request) => request.id === "lasting-q")).toBe(true);
  expect(after.some((request) => request.id === "tool-q" || request.id === "later-q")).toBe(false);
  expect(after.some((request) => request.title === "Which file?")).toBe(false);
});

// session.rs:4400: a blocked child notifies its parent and a redirect is accepted only while live.
it("blocked delegated child notifies its parent", async () => {
  const b = bench();
  const parent = b.add();
  const child = b.add({ parentId: parent.id });
  b.send(child.id, "review");
  await b.settle();
  b.calls.length = 0;
  b.agent.emit({
    type: "permission",
    id: 12,
    params: { sessionId: "s1", toolCall: { title: "Count files", kind: "execute" }, options: [] },
  });
  await b.settle();
  expect(b.calls).toContain(`blocked ${child.id}`);
  expect(b.status(child.id)).toBe("needsYou");
});
