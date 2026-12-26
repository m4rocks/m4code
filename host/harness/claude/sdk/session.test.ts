import { expect, test, vi } from "vite-plus/test";

import { ClaudeSession } from "./session.ts";

type Pushed = { uuid?: string; priority?: string; message: { content: Array<{ type: string; text?: string }> } };

/** A session on a Claude that holds its queued messages until a test has it read them. */
function session() {
  const waiting = new Set<string>();
  const pushed: Pushed[] = [];
  const updates: Array<Record<string, unknown>> = [];
  const moved: Array<string | undefined> = [];
  const registered = new Set<string>();
  const calls: string[] = [];
  let gate = Promise.resolve();
  /** Keep the next withdrawals from answering until released. */
  const hold = () => {
    let release!: () => void;
    gate = new Promise<void>((done) => (release = done));
    return release;
  };
  const input = {
    push: (message: Pushed) => {
      pushed.push(message);
      if (message.priority === "next") waiting.add(message.uuid!);
    },
    close: () => undefined,
  };
  const runtime = {
    cancelAsyncMessage: async (uuid: string) => {
      await gate;
      calls.push("withdraw");
      return waiting.delete(uuid);
    },
    interrupt: async () => void calls.push("interrupt"),
    getContextUsage: async () => ({ maxTokens: 0, totalTokens: 0 }),
    // As Claude Code 2.1.354 answers: an id it has not registered yet matches nothing, and no id is always "true".
    backgroundTasks: async (id?: string) => {
      moved.push(id);
      return id === undefined || registered.has(id);
    },
  };
  const bridge = {
    notify: (_method: string, params: { update?: Record<string, unknown> }) => {
      if (params.update) updates.push(params.update);
    },
    request: async () => null,
  };
  // Built past its private constructor, to hand it messages with no CLI behind it.
  type Built = Pick<ClaudeSession, "prompt" | "steer" | "cancel"> & { handleMessage: (message: object) => Promise<void> };
  const Session = ClaudeSession as unknown as new (...parts: unknown[]) => Built;
  const made = new Session("s1", ".", bridge, "auto", input, new AbortController(), runtime);
  const say = (words: string) => [{ type: "text", text: words }];
  const result = () => made.handleMessage({ type: "result", subtype: "success", is_error: false, usage: { input_tokens: 1, output_tokens: 2 } });
  /** What Claude Code says happened to the last message pushed. */
  const lifecycle = (state: string, uuid = pushed.at(-1)!.uuid) => made.handleMessage({ type: "command_lifecycle", command_uuid: uuid, state });
  return { calls, hold, made, say, result, lifecycle, pushed, updates, moved, registered, read: () => waiting.clear() };
}

test("a recallable steer Claude never read is withdrawn and named when the turn ends", async () => {
  const { made, say, result } = session();
  const turn = made.prompt(say("go"));
  expect(await made.steer(say("a report"), true)).toEqual({ outcome: "injected" });
  // The user's own steer is left for Claude to run.
  await made.steer(say("and this"));
  await result();
  expect(await turn).toMatchObject({ stopReason: "end_turn", _meta: { m4code: { unreadSteers: ["a report"] } } });
});

test("a steer Claude read is not named, and Stop withdraws one it had not", async () => {
  const { made, say, result, read } = session();
  const first = made.prompt(say("go"));
  await made.steer(say("a report"), true);
  read();
  await result();
  expect(await first).not.toHaveProperty("_meta");
  const second = made.prompt(say("go on"));
  await made.steer(say("another report"), true);
  await made.cancel();
  await result();
  expect(await second).toMatchObject({ stopReason: "cancelled", _meta: { m4code: { unreadSteers: ["another report"] } } });
});

test("a steer never aborts the calls in flight: Claude takes it at its next step", async () => {
  const { made, say, pushed } = session();
  void made.prompt(say("go"));
  await made.steer(say("a report"), true);
  await made.steer(say("the user"));
  // "now" ends the turn: a running call is killed and a queued one is refused as if the user had said no.
  expect(pushed.slice(1).map((message) => message.priority)).toEqual(["next", "next"]);
});

test("a steer that found no step left is run by Claude, and the turn lasts until it has", async () => {
  const { made, say, result, lifecycle } = session();
  let ended = false;
  const turn = made.prompt(say("go"));
  void turn.then(() => (ended = true));
  await made.steer(say("and this"));
  await lifecycle("queued");
  await result();
  expect(ended).toBe(false);
  await lifecycle("started");
  await result();
  expect(await turn).toMatchObject({ stopReason: "end_turn", usage: { inputTokens: 2, outputTokens: 4 } });
});

test("a steer Claude took mid-turn does not hold the turn", async () => {
  const { made, say, result, lifecycle } = session();
  const turn = made.prompt(say("go"));
  await made.steer(say("and this"));
  await lifecycle("queued");
  await lifecycle("started");
  await result();
  expect(await turn).toMatchObject({ stopReason: "end_turn" });
});

test("a Claude Code that does not report its queue never holds the turn", async () => {
  const { made, say, result } = session();
  let ended = false;
  void made.prompt(say("go")).then(() => (ended = true));
  await made.steer(say("and this"));
  await result();
  await new Promise((done) => setTimeout(done));
  expect(ended).toBe(true);
});

test("Stop drops the user's unread steer, names it, and never sends it again", async () => {
  const { made, say, result, lifecycle, pushed } = session();
  const first = made.prompt(say("go"));
  await made.steer(say("delete it all"));
  await lifecycle("queued");
  await made.cancel();
  await result();
  expect(await first).toEqual({ stopReason: "cancelled", _meta: { m4code: { droppedSteers: ["delete it all"] } } });
  void made.prompt(say("/compact"));
  expect(pushed.at(-1)!.message.content.map((block) => block.text)).toEqual(["/compact"]);
});

test("a turn that ends while Stop is still withdrawing waits for the interrupt before the next prompt", async () => {
  const { made, say, result, lifecycle, calls, hold } = session();
  const first = made.prompt(say("go"));
  await made.steer(say("and this"));
  await lifecycle("queued");
  const release = hold();
  const stopping = made.cancel();
  const ending = result();
  let ended = false;
  void first.then(() => (ended = true));
  await new Promise((done) => setTimeout(done));
  expect(ended).toBe(false);
  release();
  await Promise.all([stopping, ending]);
  await first;
  expect(calls).toEqual(["withdraw", "interrupt"]);
});

test("a result that beats the news of a queued steer still waits for it", async () => {
  const { made, say, result, lifecycle } = session();
  let ended = false;
  const turn = made.prompt(say("go"));
  void turn.then(() => (ended = true));
  await lifecycle("started");
  await made.steer(say("and this"));
  await result();
  await new Promise((done) => setTimeout(done));
  expect(ended).toBe(false);
  await lifecycle("queued");
  await lifecycle("started");
  await result();
  await turn;
});

test("Stop ends a turn that was only waiting for the steer it withdraws", async () => {
  const { made, say, result, lifecycle } = session();
  const turn = made.prompt(say("go"));
  await made.steer(say("and this"));
  await lifecycle("queued");
  await result();
  await made.cancel();
  expect(await turn).toMatchObject({ stopReason: "cancelled", _meta: { m4code: { droppedSteers: ["and this"] } } });
});

test("the host is told a steer was read when Claude takes it, not before", async () => {
  const { made, say, lifecycle, updates } = session();
  void made.prompt(say("go"));
  await made.steer(say("and this"));
  await lifecycle("queued");
  const read = () => updates.filter((update) => update.sessionUpdate === "_m4code/steers_read").length;
  expect(read()).toBe(0);
  await lifecycle("started");
  expect(read()).toBe(1);
});

test("a long foreground command is moved once Claude has registered it, and is not background before", async () => {
  vi.useFakeTimers();
  const { made, say, updates, moved, registered } = session();
  void made.prompt(say("go"));
  await made.handleMessage({
    type: "assistant",
    parent_tool_use_id: null,
    message: { id: "m1", content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "just contract" } }] },
  });
  await made.steer(say("a report"), true);
  await vi.advanceTimersByTimeAsync(1100);
  await made.handleMessage({ type: "system", subtype: "task_started", task_id: "k1", tool_use_id: "t1", is_backgrounded: false, description: "just contract" });
  registered.add("t1");
  await vi.advanceTimersByTimeAsync(1100);
  expect(moved).toEqual(["t1", "t1"]);
  expect(updates.filter((update) => update.sessionUpdate === "tool_call_update")).toEqual([]);
  await made.handleMessage({ type: "system", subtype: "task_updated", task_id: "k1", patch: { is_backgrounded: true } });
  expect(updates.at(-1)).toMatchObject({ toolCallId: "t1", status: "in_progress", _meta: { m4code: { background: true, taskId: "k1" } } });
  vi.useRealTimers();
});

test("a foreground command that ends is completed by its result alone", async () => {
  const { made, say, updates } = session();
  void made.prompt(say("go"));
  await made.handleMessage({
    type: "assistant",
    parent_tool_use_id: null,
    message: { id: "m1", content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "ls" } }] },
  });
  await made.handleMessage({ type: "system", subtype: "task_started", task_id: "k1", tool_use_id: "t1", is_backgrounded: false, description: "ls" });
  await made.handleMessage({ type: "system", subtype: "task_notification", task_id: "k1", tool_use_id: "t1", status: "completed", summary: "ls" });
  await made.handleMessage({ type: "user", parent_tool_use_id: null, message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "a.txt" }] } });
  expect(updates.filter((update) => update.sessionUpdate === "tool_call_update")).toMatchObject([{ status: "completed", rawOutput: { output: "a.txt" } }]);
});
