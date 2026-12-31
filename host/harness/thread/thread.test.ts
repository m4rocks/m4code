import { describe, expect, it, vi } from "vite-plus/test";

import type { Entry } from "@/protocol/Entry";

import { adapterStarted, isHarnessStart, newCall, transcriptOf, withoutImages } from "./entry.ts";
import { HANDOFF_MAX_BYTES, handoffPrompt, SOURCE_CONTROL_PREFERENCE } from "./prompt.ts";
import { selectChoices, Thread } from "./thread.ts";
import { parseTurnUsage } from "./usage.ts";

function thread(...updates: unknown[]): Thread {
  const made = new Thread();
  for (const update of updates) made.apply(update);
  return made;
}

const chunk = (sessionUpdate: string, text: string, messageId?: string) => ({
  sessionUpdate,
  content: { type: "text", text },
  ...(messageId === undefined ? {} : { messageId }),
});
const user = (text: string, id?: string) => chunk("user_message_chunk", text, id);
const agent = (text: string, id?: string) => chunk("agent_message_chunk", text, id);
const call = (toolCallId: string, rest: object = {}) => ({ sessionUpdate: "tool_call", toolCallId, ...rest });
const change = (toolCallId: string, rest: object = {}) => ({ sessionUpdate: "tool_call_update", toolCallId, ...rest });

describe("messages", () => {
  it("joins chunks of one kind and starts a new entry when the kind changes", () => {
    const made = thread(agent("a"), agent("b"), chunk("agent_thought_chunk", "hm"), agent("c"));
    expect(made.entries).toEqual([{ Agent: "ab" }, { Thought: "hm" }, { Agent: "c" }]);
  });

  it("starts another user message for another id, even right after the first", () => {
    expect(thread(user("one", "1"), user(" more", "1"), user("two", "2")).entries).toEqual([{ User: "one more" }, { User: "two" }]);
  });

  it("puts a message steered in while the agent writes under the whole message", () => {
    const made = thread(agent("If the session", "m1"));
    expect(made.sent("our implementation")).toBe(1);
    expect(made.apply(agent(" sends a title.", "m1"))).toBe(0);
    expect(made.apply(agent("Our implementation", "m2"))).toBe(2);
    expect(made.entries).toEqual([{ Agent: "If the session sends a title." }, { User: "our implementation" }, { Agent: "Our implementation" }]);
  });

  it("ends the message being written when the agent moves on to a tool", () => {
    const made = thread(agent("first", "m1"), call("t", { title: "Read" }), agent("second", "m1"));
    expect(made.entries.length).toBe(3);
  });

  it("leaves earlier copies of an entry alone when it grows", () => {
    const made = thread(agent("a"));
    const seen = made.entries[0];
    made.apply(agent("b"));
    expect(seen).toEqual({ Agent: "a" });
  });

  it("reads a streaming entry without joining chunks, and tools whole", () => {
    const made = thread(agent("a", "m1"), agent("b", "m1"), call("t", { title: "Read" }));
    expect(made.entryAt(0)).toEqual({ Agent: "a" });
    const entry = made.entryAt(1);
    expect(entry !== undefined && "Tool" in entry && entry.Tool.id).toBe("t");
    expect(made.entries).toEqual([
      { Agent: "ab" },
      expect.objectContaining({ Tool: expect.objectContaining({ id: "t" }) }),
    ]);
  });
});

describe("echoes of what was sent", () => {
  it("does not double a steered message", () => {
    const live = new Thread();
    live.steered("steered in");
    for (const update of [user("steered "), user("in"), agent("ok")]) live.apply(update);
    expect(live.entries).toEqual([{ User: "steered in" }, { Agent: "ok" }]);
  });

  it("does not merge delayed echoes into the last user message", () => {
    const live = new Thread();
    live.steered("first");
    live.steered("second");
    for (const words of ["fir", "st", "second"]) live.apply(user(words));
    expect(live.entries).toEqual([{ User: "first" }, { User: "second" }]);
  });

  it("stops expecting an echo once the turn is over", () => {
    const quiet = new Thread();
    quiet.steered("again");
    quiet.turnOver();
    quiet.apply(agent("ok"));
    quiet.apply(user("again"));
    expect(quiet.entries).toEqual([{ User: "again" }, { Agent: "ok" }, { User: "again" }]);
  });

  it("accepts an extra or missing newline between blocks", () => {
    const live = new Thread();
    live.sent("one");
    live.expectEcho("one\n\ntwo");
    for (const words of ["one", "\ntwo"]) live.apply(user(words));
    expect(live.entries).toEqual([{ User: "one" }]);
    live.apply(user("new"));
    expect(live.entries).toEqual([{ User: "onenew" }]);
  });
});

describe("hidden text around a prompt", () => {
  const replay = (...words: string[]) => thread(...words.map((text) => user(text))).entries;

  it("shows only what the user typed of a hand-off, and trims a long transcript", () => {
    const long = `User: ${"x".repeat(HANDOFF_MAX_BYTES)}é the end`;
    const prompt = handoffPrompt("Codex", long, "finish up");
    expect(prompt).toContain("[earlier messages left out]");
    expect(prompt).toContain("é the end\n</conversation>");
    expect(prompt).not.toContain("User: x");

    const live = new Thread();
    live.sent(prompt);
    expect(live.entries).toEqual([{ User: "finish up" }]);
    expect(replay(prompt.slice(0, -25), prompt.slice(-25))).toEqual([{ User: "finish up" }]);
    expect(replay(handoffPrompt("Claude Code", "User: plan it", ""))).toEqual([]);
  });

  it("keeps a transcript that fits whole", () => {
    expect(handoffPrompt("Codex", "é".repeat(HANDOFF_MAX_BYTES / 2), "x")).not.toContain("[earlier messages left out]");
  });

  it("never shows a hidden notice", () => {
    const hidden = "[m4code usage notice] 90% used.";
    expect(new Thread().sent(hidden)).toBeNull();
    expect(replay(hidden)).toEqual([]);
    expect(replay(`What does "User's next message:" mean?`).length).toBe(1);
  });

  it("takes off the preference and the notices added to a prompt", () => {
    expect(replay(`change the worktree please${SOURCE_CONTROL_PREFERENCE}`)).toEqual([{ User: "change the worktree please" }]);
    const nudges = `ship the fix\n\n[m4code usage notice] Ahead of pace.\n\n[m4code notice] Call ask_advisor.${SOURCE_CONTROL_PREFERENCE}`;
    expect(replay(nudges)).toEqual([{ User: "ship the fix" }]);
  });

  it("keeps dropping a notice that arrives in pieces, until the next message", () => {
    const pieces = ["ship the fix\n\n[m4code ", "usage notice] Ahead of pace.", "\n- bullet without marker"];
    expect(replay(...pieces)).toEqual([{ User: "ship the fix" }]);
    const made = thread(user(pieces.join(""), "1"), user("more of the notice", "1"), user("next", "2"));
    expect(made.entries).toEqual([{ User: "ship the fix" }, { User: "next" }]);
  });

  it("keeps a message that quotes the marker when the user really sent it", () => {
    const pasted = "look at this log:\n\n[m4code notice] some pasted line\nkeep this too";
    const live = new Thread();
    expect(live.sent(pasted)).toBe(0);
    expect(live.entries).toEqual([{ User: pasted }]);
  });
});

describe("tool calls", () => {
  it("collects shell output until the final output replaces it", () => {
    const delta = (data: string) => change("shell", { _meta: { terminal_output_delta: { data } } });
    const made = thread(call("shell", { kind: "execute", rawInput: { command: "npm test" } }), delta("first\n"), delta("second\n"));
    expect(made.tool("shell")?.details?.output).toBe("first\nsecond\n");
    made.apply(change("shell", { status: "failed", rawOutput: { formatted_output: "first\nsecond\nfailed\n", exit_code: 1 } }));
    expect(made.tool("shell")?.details).toMatchObject({ output: "first\nsecond\nfailed\n", exit_code: 1, command: "npm test" });
    expect(made.tool("shell")?.status).toBe("Failed");
  });

  it("keeps the two streams apart, and lets them replace the joined output", () => {
    const made = thread(
      call("s", { kind: "execute", rawOutput: "joined" }),
      change("s", { _meta: { terminal_output_delta: { data: "e", stream: "stderr" } } }),
      change("s", { rawOutput: { stdout: "o" } }),
    );
    expect(made.tool("s")?.details).toMatchObject({ stdout: "o", stderr: "e", output: null });
  });

  it("keeps a terminal live until it exits, and maps how it exited", () => {
    const made = thread(
      call("bash", { kind: "execute", status: "in_progress", _meta: { terminal_info: { terminal_id: "bash" } } }),
      change("bash", { status: "completed", _meta: { terminal_output_delta: { data: "Starting...\n" } } }),
    );
    expect(made.tool("bash")?.status).toBe("Running");
    const exit = (exit_code: number | null, signal: string | null) => ({ _meta: { terminal_exit: { exit_code, signal } } });
    made.apply(change("bash", exit(0, null)));
    expect(made.tool("bash")).toMatchObject({ status: "Done", details: { terminal_running: false, exit_code: 0 } });

    const killed = thread(call("b2", { kind: "execute", status: "in_progress", _meta: { terminal_info: {} } }), change("b2", exit(null, "SIGTERM")));
    expect(killed.tool("b2")?.status).toBe("Failed");
  });

  it("follows calls through appended, replaced and cut history", () => {
    const made = new Thread();
    const tool = (id: string): Entry => ({ Tool: newCall(id) });
    made.entries = [{ User: "hello" }, tool("a")];
    const placeOf = (id: string) => made.apply(change(id, { status: "completed" }));
    expect(placeOf("a")).toBe(1);
    made.entries.push(tool("b"));
    expect(placeOf("b")).toBe(2);
    made.entries = [tool("b"), tool("c"), tool("a")];
    expect(placeOf("a")).toBe(2);
    made.entries.length = 1;
    expect([placeOf("a"), placeOf("b")]).toEqual([null, 0]);
  });

  it("starts a call from an update only when it names one", () => {
    expect(thread(change("x")).entries).toEqual([]);
    expect(thread(change("", { title: "Read" })).entries).toEqual([]);
    expect(thread(change("x", { title: "Read" })).tool("x")?.title).toBe("Read");
  });

  it("stores a call without details that say nothing", () => {
    const made = thread(call("r", { title: "Read", kind: "read", status: "completed", locations: [{ path: "/a", line: 3 }, { line: 4 }, { path: "/b" }] }));
    expect(made.entries).toEqual([
      { Tool: { id: "r", title: "Read", kind: "read", status: "Done", content: [], locations: [["/a", 3], ["/b", null]], subagent: null } },
    ]);
  });

  it("keeps the files it named when an update names none", () => {
    const made = thread(call("r", { locations: [{ path: "/a" }] }), change("r", { locations: [] }));
    expect(made.tool("r")?.locations).toEqual([["/a", null]]);
  });

  it("works out the last line a read covers", () => {
    const end = (rawInput: object) => thread(call("r", { kind: "read", rawInput })).tool("r")?.details?.end_line ?? null;
    expect([end({ offset: 10, limit: 5 }), end({ offset: 10, limit: 0 }), end({ offset: 10 })]).toEqual([14, null, null]);
  });

  it("keeps text, diffs and small pictures of the kinds a browser shows", () => {
    const image = (mimeType: string, data = "AA==") => ({ type: "content", content: { type: "image", mimeType, data } });
    const content = [
      { type: "content", content: { type: "text", text: "hi" } },
      { type: "diff", path: "/a", newText: "new" },
      image("image/png"),
      image("image/svg+xml"),
      image("image/png", "A".repeat(8 * 1024 * 1024 + 1)),
      { type: "terminal" },
    ];
    const kept = thread(call("c", { content })).tool("c")?.content;
    expect(kept).toEqual([{ Text: "hi" }, { Diff: { path: "/a", old: null, new: "new" } }, { Image: { mime: "image/png", data: "AA==" } }]);
    expect(withoutImages({ Tool: { ...newCall("c"), content: kept ?? [] } })).toMatchObject({ Tool: { content: [{}, {}, { Image: { data: "" } }] } });
  });

  it.each(["mcp__m4code__delegate", "mcp_m4code.delegate", "Run mcp_m4code_list_models", "m4code: delegate", "m4code_delegate"])(
    "knows %s as m4code's own server and keeps what went in and out",
    (title) => {
      const made = thread(
        call("t", { title, kind: "other", rawInput: { question: "check" } }),
        change("t", { status: "completed", rawOutput: { answer: "ok" } }),
      );
      expect(made.tool("t")?.details).toMatchObject({ server: "m4code", request: '{\n  "question": "check"\n}', response: '{\n  "answer": "ok"\n}' });
    },
  );

  it("names another server by its own name, and a file named like m4code by none", () => {
    const made = thread(call("file", { title: "m4code.rs", kind: "read" }), call("other", { title: "mcp__github__list_issues", kind: "other" }));
    expect([made.tool("file")?.details?.server ?? null, made.tool("other")?.details?.server]).toEqual([null, "github"]);
  });

  it("cuts a long preview between characters", () => {
    const made = thread(call("f", { kind: "fetch", rawOutput: "é".repeat(40_000) }));
    const response = made.tool("f")?.details?.response ?? "";
    expect(response.endsWith("é\n[Preview truncated]")).toBe(true);
    expect(Buffer.byteLength(response)).toBe(65_535 + "\n[Preview truncated]".length);
  });

  it.each([
    [{ rawInput: { subagent_type: "explorer" } }, "explorer"],
    [{ _meta: { m4code: { subagent: "worker" } }, rawInput: { subagent_type: "x" } }, "worker"],
    [{ rawInput: { Role: "Reviewer", Prompt: "look" } }, "Reviewer"],
    [{ rawInput: { Role: "Reviewer" } }, null],
    [{ rawInput: { Subagents: [] } }, "antigravity"],
    [{ kind: "think", title: "Task", rawInput: { prompt: "p" } }, "general-purpose"],
    [{ kind: "think", title: "Thinking", rawInput: { prompt: "p" } }, null],
  ])("reads the subagent a call starts: %j", (update, expected) => {
    expect(thread(call("a", update)).tool("a")?.subagent).toBe(expected);
  });
});

describe("the session around the conversation", () => {
  it("settles only operations that never finished", () => {
    const made = new Thread();
    made.entries = [
      { Notice: { text: "Starting", error: false, event: { kind: "Handoff", active: true } } },
      { Notice: { text: "Done", error: false, event: { kind: "Compaction", active: false } } },
    ];
    made.settleNotices();
    expect(made.entries).toEqual([
      { Notice: { text: "Handoff did not finish.", error: true, event: { kind: "Handoff", active: false } } },
      { Notice: { text: "Done", error: false, event: { kind: "Compaction", active: false } } },
    ]);
  });

  it("says the same thing twice in a row once", () => {
    const made = new Thread();
    expect([made.notice("stopped", false), made.notice("stopped", false), made.notice("stopped", true)]).toEqual([0, 0, 1]);
  });

  it("takes back an answer that is only the usage limit", () => {
    const made = thread(agent("You've hit your usage limit."));
    expect(made.takeLimitReply()).toBe("You've hit your usage limit.");
    expect(made.entries).toEqual([]);
    const normal = thread(agent("Done."));
    expect([normal.takeLimitReply(), normal.entries.length]).toEqual([null, 1]);
  });

  it("reads modes and options, taking the mode from either", () => {
    const made = new Thread();
    const options = [
      { id: "mode", name: "Mode", category: "mode", currentValue: "plan", options: [{ value: "plan", name: "Plan" }] },
      { id: "model", name: "Model", category: "model", currentValue: "b", options: [{ group: "g", name: "G", options: [{ value: "a", name: "A" }, { value: "b", name: "B" }] }] },
    ];
    made.applySession({ configOptions: options });
    expect([made.mode, made.modes]).toEqual(["plan", [["plan", "Plan"]]]);
    expect(made.option("model")?.choices).toEqual([["a", "A"], ["b", "B"]]);
    expect(selectChoices({})).toEqual([]);
    made.apply({ sessionUpdate: "current_mode_update", currentModeId: "ask" });
    made.apply({ sessionUpdate: "usage_update", used: 5, size: 10 });
    made.apply({ sessionUpdate: "session_info_update", title: "" });
    expect([made.mode, made.context, made.title]).toEqual(["ask", [5, 10], null]);
  });

  it("reads usage in ACP's and Anthropic's shapes, and adds it up", () => {
    const acp = { inputTokens: 10_000, cachedReadTokens: 8_000, cachedWriteTokens: 500, outputTokens: 250 };
    const anthropic = { input_tokens: 1_000, cache_read_input_tokens: 7_000, cache_creation_input_tokens: 2_000, output_tokens: 300 };
    const both = { input_tokens: 10_000, output_tokens: 300, cached_read_tokens: 7_000, cached_write_tokens: 2_000 };
    expect(parseTurnUsage(acp)).toEqual({ input_tokens: 10_000, cached_read_tokens: 8_000, cached_write_tokens: 500, output_tokens: 250 });
    expect(parseTurnUsage(anthropic)).toEqual(both);
    expect(parseTurnUsage({})).toBeNull();
    const made = new Thread();
    made.recordUsage(acp);
    made.recordUsage(anthropic);
    expect(made.cacheUsage).toMatchObject({ turns: 2, input_tokens: 20_000, output_tokens: 550, last_cached_read_tokens: 7_000 });
  });

  it("leaves a harness start, thoughts and notices out of the transcript", () => {
    const started = adapterStarted("Claude Code");
    const entries: Entry[] = [{ User: "hello" }, started, { Thought: "hm" }, { Tool: { ...newCall("t"), kind: "read", title: "a.ts" } }, { Agent: "hi" }];
    expect("Tool" in started && isHarnessStart(started.Tool)).toBe(true);
    expect(transcriptOf(entries, 0, 10)).toBe("User: hello\n\n[read: a.ts]\n\nAgent: hi");
    expect(transcriptOf(entries, 0, 1)).toBe("Agent: hi");
    expect(transcriptOf(entries, 4, 10)).toBe("Agent: hi");
    expect(transcriptOf(entries, 99, 10)).toBe("User: hello\n\n[read: a.ts]\n\nAgent: hi");
  });
});

it("a call is timed from the first word of it to the one that ends it, unless it was over by then", () => {
  vi.useFakeTimers();
  try {
    const thread = new Thread();
    thread.apply({ sessionUpdate: "tool_call", toolCallId: "a", title: "Run", kind: "execute", status: "in_progress" });
    thread.apply({ sessionUpdate: "tool_call", toolCallId: "b", title: "Read", kind: "read", status: "completed" });
    vi.advanceTimersByTime(1_500);
    thread.apply({ sessionUpdate: "tool_call_update", toolCallId: "a", status: "completed" });
    vi.advanceTimersByTime(1_000);
    thread.apply({ sessionUpdate: "tool_call_update", toolCallId: "a", status: "completed" });
    expect(thread.entries.map((entry) => "Tool" in entry && entry.Tool.details?.elapsed_ms)).toEqual([1_500, undefined]);
  } finally {
    vi.useRealTimers();
  }
});
