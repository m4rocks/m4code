import { Effect } from "effect";
import { afterEach, beforeAll, expect, it } from "vite-plus/test";

import type { Harness } from "@/protocol/Harness";
import { adapterOf } from "../../harness/registry.ts";
import { makeBench, testAdapter, warmBench, WARM_BENCH_TIMEOUT } from "../bench.ts";

const benches: ReturnType<typeof makeBench>[] = [];
beforeAll(warmBench, WARM_BENCH_TIMEOUT);
const bench = (harness: Harness = "claude") => {
  const b = makeBench(testAdapter(harness, {}, adapterOf(harness).protocol));
  benches.push(b);
  return b;
};
afterEach(async () => {
  for (const b of benches.splice(0)) await b.close();
});
const running = {
  sessionUpdate: "tool_call",
  toolCallId: "call_1",
  title: "Audit",
  kind: "think",
  status: "in_progress",
  rawInput: { subagent_type: "Explore", description: "Audit", prompt: "Look." },
  _meta: { m4code: { subagent: "Explore" } },
};

// session.rs:4349: children settle on stop and rewind, retaining their final words.
it.each([false, true])("native children settle on rewind=%s", async (rewind) => {
  const b = bench();
  const t = b.add();
  b.send(t.id, "go");
  await b.settle();
  b.agent.update(running);
  b.agent.update({
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: "Last words." },
    _meta: { m4code: { subagentCallId: "call_1" } },
  });
  await b.settle();
  const child = b.db.threads().find((row) => row.parentId === t.id);
  expect(child?.status).toBe("working");
  if (rewind) {
    b.session(t.id).send({ type: "truncate", length: 0 });
    await b.settle();
  } else await Effect.runPromise(b.session(t.id).stop());
  expect(b.db.thread(child?.id ?? "")?.status).toBe("stopped");
  expect(b.entries(child?.id ?? "")).toContainEqual({ Agent: "Last words." });
});

// session.rs:4371: only the parent's own unprompted work starts a parent turn.
it("background child words cannot wake an idle parent", async () => {
  const b = bench();
  const t = b.add();
  b.send(t.id, "go");
  await b.settle();
  b.agent.update(running);
  b.agent.update({ sessionUpdate: "tool_call_update", toolCallId: "call_1", status: "completed" });
  b.agent.prompts[0]?.answer({ stopReason: "end_turn" });
  await b.settle();
  b.agent.update({
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: "Still looking." },
    _meta: { m4code: { subagentCallId: "call_1" } },
  });
  await b.settle();
  expect(b.status(t.id)).toBe("idle");
  b.agent.says("Parent work.");
  await b.settle();
  expect(b.status(t.id)).toBe("working");
});

// session.rs:5729: native steps and replies belong on the child, not its parent.
it("native child projection keeps its prompt, internal steps and reply", async () => {
  const b = bench();
  const t = b.add();
  b.send(t.id, "go");
  await b.settle();
  b.agent.update(running);
  b.agent.update({
    sessionUpdate: "tool_call",
    toolCallId: "child_read_1",
    title: "Read src/mcp/mod.rs",
    kind: "read",
    status: "completed",
    _meta: { m4code: { subagentCallId: "call_1" } },
  });
  b.agent.update({
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: "MCP tools are configured in session.rs." },
    _meta: { m4code: { subagentCallId: "call_1" } },
  });
  b.agent.update({ sessionUpdate: "tool_call_update", toolCallId: "call_1", status: "completed" });
  await b.pass(250);
  const child = b.db.threads().find((row) => row.parentId === t.id);
  expect(child).toMatchObject({ native: true, side: false, title: "Audit", status: "idle" });
  expect(b.entries(child?.id ?? "")).toEqual(
    expect.arrayContaining([
      { User: "Look." },
      { Agent: "MCP tools are configured in session.rs." },
      expect.objectContaining({ Tool: expect.objectContaining({ id: "child_read_1" }) }),
    ]),
  );
  expect(b.entries(t.id).some((entry) => "Tool" in entry && entry.Tool.id === "child_read_1")).toBe(false);
});

// session.rs:5899: standard ACP child sessions retain their own live state and failure.
it("Codex ACP children keep their own session updates and terminal status", async () => {
  const b = bench("codex");
  const t = b.add({ harness: "codex" });
  b.send(t.id, "go");
  await b.settle();
  const sid = "acp-session:subagent:worker";
  b.agent.update({
    sessionUpdate: "subagent_update",
    sessionId: sid,
    title: "Explorer",
    description: "explorer",
    capabilities: {},
  });
  b.agent.update({ sessionUpdate: "subagent_update", sessionId: sid, state: { state: "running" } });
  await b.settle();
  const child = b.db.threads().find((row) => row.parentId === t.id);
  expect(child).toMatchObject({ native: true, harness: "codex", title: "Explorer", status: "working" });
  b.agent.update(
    {
      sessionUpdate: "session_message",
      messageId: "m-1",
      senderSessionId: "s1",
      recipientSessionId: sid,
      content: [{ type: "text", text: "Inspect the sidebar code" }],
    },
    sid,
  );
  b.agent.update(
    {
      sessionUpdate: "config_option_update",
      configOptions: [{ id: "model", category: "model", type: "select", currentValue: "gpt-5.3-codex" }],
    },
    sid,
  );
  b.agent.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Found the root cause." } }, sid);
  await b.pass(250);
  expect(b.db.thread(child?.id ?? "")?.model).toBe("gpt-5.3-codex");
  expect(b.entries(child?.id ?? "")).toContainEqual({ Agent: "Found the root cause." });
  b.agent.update({ sessionUpdate: "subagent_update", sessionId: sid, state: { state: "idle", stopReason: "end_turn" } });
  await b.settle();
  expect(b.status(child?.id ?? "")).toBe("idle");
  b.agent.update({ sessionUpdate: "subagent_update", sessionId: sid, state: { state: "running" } });
  b.agent.update({
    sessionUpdate: "subagent_update",
    sessionId: sid,
    state: { state: "idle", stopReason: "error", error: { message: "Timed out" } },
  });
  await b.settle();
  expect(b.db.thread(child?.id ?? "")).toMatchObject({ status: "failed", statusReason: "Timed out" });
});

// session.rs:5798,6000: a launch confirmation is not a child's final answer; prefixed tools route to it.
it.each([false, true])("Antigravity child launch and settlement, prefixed=%s", async (prefixed) => {
  const b = bench("antigravity");
  const t = b.add({ harness: "antigravity" });
  b.send(t.id, "go");
  await b.settle();
  b.agent.update({
    sessionUpdate: "tool_call",
    toolCallId: "agy_sub_1",
    title: `${prefixed ? "Run " : ""}invoke_subagent`,
    kind: "other",
    status: "in_progress",
    rawInput: { Role: "Diff Reviewer", Prompt: "Review changes." },
  });
  b.agent.update({
    sessionUpdate: "tool_call_update",
    toolCallId: "agy_sub_1",
    status: "completed",
    content: [
      { type: "content", content: { type: "text", text: 'Created the following subagent:\n{"conversationId":"conv-agy-999"}' } },
    ],
  });
  await b.pass(250);
  const child = b.db.threads().find((row) => row.parentId === t.id);
  expect(child).toMatchObject({ title: "Diff Reviewer", status: "working" });
  expect(b.entries(child?.id ?? "").some((entry) => "Agent" in entry)).toBe(false);
  b.agent.update({
    sessionUpdate: "tool_call",
    toolCallId: "conv-agy-999:read-1",
    title: "Read lib.rs",
    kind: "read",
    status: "in_progress",
  });
  await b.pass(250);
  expect(b.entries(child?.id ?? "").some((entry) => "Tool" in entry && entry.Tool.id === "conv-agy-999:read-1")).toBe(true);
  expect(b.entries(t.id).some((entry) => "Tool" in entry && entry.Tool.id === "conv-agy-999:read-1")).toBe(false);
  if (prefixed) {
    b.agent.update({
      sessionUpdate: "tool_call",
      toolCallId: "kill-1",
      title: "Run manage_subagents",
      status: "in_progress",
      rawInput: { Action: "kill", ConversationIds: ["conv-agy-999"] },
    });
    b.agent.update({ sessionUpdate: "tool_call_update", toolCallId: "kill-1", status: "completed" });
    await b.settle();
    expect(b.db.thread(child?.id ?? "")).toMatchObject({ status: "stopped", statusReason: "Stopped" });
  } else {
    b.agent.update({
      sessionUpdate: "tool_call",
      toolCallId: "stop",
      title: "manage_subagents",
      status: "in_progress",
      rawInput: { Action: "kill_all" },
    });
    b.agent.update({ sessionUpdate: "tool_call_update", toolCallId: "stop", status: "failed" });
    await b.settle();
    expect(b.status(child?.id ?? "")).toBe("working");
    b.agent.update({
      sessionUpdate: "user_message_chunk",
      content: { type: "text", text: "[Message] timestamp=2026-12-14T17:00:00Z sender=conv-agy-999 content=Found the bug." },
    });
    await b.settle();
    expect(b.status(child?.id ?? "")).toBe("idle");
  }
});

// session.rs:5870: shutdown settles standard ACP children as well as native tool children.
it("shutdown stops agents started by the session's agent", async () => {
  const b = bench("codex");
  const t = b.add({ harness: "codex" });
  b.send(t.id, "go");
  await b.settle();
  b.agent.update({
    sessionUpdate: "subagent_update",
    sessionId: "child",
    title: "Explorer",
    description: "explorer",
    capabilities: {},
  });
  b.agent.update({ sessionUpdate: "subagent_update", sessionId: "child", state: { state: "running" } });
  await b.settle();
  const child = b.db.threads().find((row) => row.parentId === t.id);
  expect(child?.status).toBe("working");
  await Effect.runPromise(b.session(t.id).stop());
  expect(b.status(child?.id ?? "")).toBe("stopped");
});
