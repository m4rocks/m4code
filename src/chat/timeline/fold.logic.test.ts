import { describe, expect, it } from "vite-plus/test";

import type { Entry } from "@/protocol/Entry";
import type { EntryOrigin } from "@/protocol/EntryOrigin";
import type { ThreadSummary } from "@/protocol/ThreadSummary";
import type { ToolCall } from "@/protocol/ToolCall";
import type { TurnSpan } from "@/protocol/TurnSpan";

import { timelineItems, type FoldedItem, type FoldInput } from "./fold.logic";
import { isProgressNote } from "./reply.logic";
import { timelineStatus } from "./status.logic";

const LONG = "The parser drops the last token whenever the input ends inside a string, because the loop that reads it returns early. ".repeat(3);
const LIST = "Two things are wrong:\n\n- the loop returns early\n- the error is swallowed";

function call(id: string, over: Partial<ToolCall> = {}): ToolCall {
  return { id, title: `Run ${id}`, kind: "execute", status: "Running", content: [], locations: [], subagent: null, ...over };
}
const spawn = (id: string) => call(id, { title: "mcp__m4code__spawn_subagent", kind: "other" });
const send = (id: string) => call(id, { title: "mcp__m4code__send_subagent_message", kind: "other" });
const notice = (text: string, threadId?: string, event?: { kind: "Compaction" | "Review"; active: boolean }): Entry =>
  ({ Notice: { text, error: false, threadId, event } });

/** A session as the host records one: entries appended and updated, and a span for every run. */
class Session {
  entries: Entry[] = [];
  origins: (EntryOrigin | null)[] = [];
  spans: TurnSpan[] = [];
  running = false;
  private clock = 0;
  private seen: FoldedItem[] = [];
  private settled: string[] = [];

  input(): FoldInput {
    return { spans: this.spans, origins: this.origins, running: this.running, turnStartedAt: this.running ? this.spans.at(-1)!.startedAt : null };
  }

  items(): FoldedItem[] {
    return timelineItems(this.entries, this.input());
  }

  /** What holds after every step: rows are only added at the end or updated in place, and one status says it runs. */
  private check() {
    // What the status shows is no row yet.
    const items = this.items().filter((item) => !(item.kind === "activity" && item.block.live));
    const status = timelineStatus(this.entries, { ...this.input(), sending: false, waiting: null, threadId: "t", threads: {} });
    expect(status === null).toBe(!this.running && !this.reviewing);
    if (this.running) {
      const name = (item: FoldedItem) => `${item.kind} ${item.key}`;
      expect(items.map(name).slice(0, this.seen.length)).toEqual(this.seen.map(name));
      // What an earlier run left is exactly as it left it.
      expect(JSON.stringify(items.slice(0, this.settled.length))).toBe(`[${this.settled.join(",")}]`);
      this.seen = items;
    }
  }

  private get reviewing() {
    return this.entries.some((entry) => "Notice" in entry && entry.Notice.event?.kind === "Review" && entry.Notice.event.active);
  }

  private push(entry: Entry, origin: EntryOrigin | null = null) {
    this.entries.push(entry);
    this.origins.push(origin);
    this.check();
    return this.entries.length - 1;
  }

  start(prompt: string) {
    this.spans = [...this.spans, { entryIndex: this.entries.length, startedAt: (this.clock += 100_000), endedAt: null }];
    this.seen = this.items();
    this.settled = this.seen.map((item) => JSON.stringify(item));
    this.running = true;
    return this.push({ User: prompt });
  }

  steer(text: string) {
    return this.push({ User: text }, { kind: "steer" });
  }

  end(ms = 63_000) {
    this.spans = this.spans.map((span) => (span.endedAt === null ? { ...span, endedAt: span.startedAt + ms } : span));
    this.running = false;
    const before = this.seen;
    this.check();
    // Settling keeps every card, notice, bubble and message with substance, in the order it had.
    const kept = (item: FoldedItem) =>
      item.kind === "subagents" || (item.kind === "row" && !(item.row.kind === "agent" && isProgressNote(item.row.text)));
    const after = this.items().map((item) => item.key);
    expect(after.filter((key) => before.some((item) => item.key === key && kept(item)))).toEqual(before.filter(kept).map((item) => item.key));
    this.seen = [];
  }

  /** A message or thought, a few words at a time. */
  private stream(kind: "Agent" | "Thought", text: string) {
    let at: number | null = null;
    for (let end = 12; end < text.length + 12; end += 12) {
      const entry = { [kind]: text.slice(0, end) } as Entry;
      if (at === null) at = this.push(entry);
      else {
        this.entries[at] = entry;
        this.check();
      }
    }
  }

  say(text: string) {
    this.stream("Agent", text);
  }

  think(text: string) {
    this.stream("Thought", text);
  }

  tool(tool: ToolCall, done: Partial<ToolCall> = {}, during?: () => void) {
    const at = this.push({ Tool: tool });
    during?.();
    this.entries[at] = { Tool: { ...tool, status: "Done", ...done } };
    this.check();
  }

  note(text: string, threadId?: string, event?: { kind: "Compaction" | "Review"; active: boolean }) {
    return this.push(notice(text, threadId, event));
  }

  rewrite(at: number, entry: Entry) {
    this.entries[at] = entry;
    this.check();
  }

  /** The timeline in short: who spoke, what each work line holds, which cards stand where. */
  shape(): string[] {
    return this.items().map((item) => {
      if (item.kind === "activity") {
        const steps = item.block.steps.map((step) => (step.kind === "tool" ? step.call.id : step.kind === "thought" ? "thought" : step.kind));
        if (item.block.live) return `status(${steps.join(" ")})`;
        return `work(${steps.join(" ")})${item.block.durationMs === null ? "" : ` ${item.block.durationMs / 1000}s`}`;
      }
      if (item.kind === "subagents") return `cards(${item.group.notices.map((row) => row.text.split(" ")[0]).join(" ")})`;
      const text = item.row.text;
      return `${item.row.kind}:${text === LONG ? "long" : text === LIST ? "list" : text}`;
    });
  }

  /** The same rows from a conversation read back. */
  reloaded(): void {
    expect(timelineItems(JSON.parse(JSON.stringify(this.entries)), this.input())).toEqual(this.items());
  }
}

describe("a conversation replayed as it arrives", () => {
  it("keeps every message where it was written, with the work between them as one line", () => {
    const s = new Session();
    s.start("Fix the parser");
    s.think("Where is it?");
    s.say("Let me look.");
    s.tool(call("read"));
    s.tool(call("grep"));
    s.say(LONG);
    s.tool(call("edit", { kind: "edit" }));
    s.say(LIST);
    s.think("Now the tests");
    s.say("Running the tests.");
    s.tool(call("test"));
    s.say("Fixed.");
    expect(s.shape()).toEqual([
      "user:Fix the parser", "work(thought)", "agent:Let me look.", "work(read grep)", "agent:long", "work(edit)", "agent:list",
      "work(thought)", "agent:Running the tests.", "work(test)", "agent:Fixed.",
    ]);
    s.end();
    expect(s.shape()).toEqual([
      "user:Fix the parser", "work(thought commentary read grep)", "agent:long", "work(edit)", "agent:list",
      "work(thought commentary test) 63s", "agent:Fixed.",
    ]);
    s.reloaded();
  });

  it("shows the latest work only in the status, and makes it a line when the next row arrives", () => {
    const s = new Session();
    s.start("Go");
    s.say("Looking.");
    s.tool(call("one"));
    expect(s.shape()).toEqual(["user:Go", "agent:Looking.", "status(one)"]);
    s.say("Found it.");
    expect(s.shape()).toEqual(["user:Go", "agent:Looking.", "work(one)", "agent:Found it."]);
  });

  it("leaves no step for a scout, whose card says it", () => {
    const s = new Session();
    s.start("Go");
    s.tool(call("scout", { title: "mcp__m4code__scout_context", kind: "other" }), {}, () => void s.note("Context scout (Codex).", "x"));
    s.say("Done.");
    expect(s.shape()).toEqual(["user:Go", "cards(Context)", "agent:Done."]);
  });

  it("gives every start and every new message of a subagent its card, and groups neighbours", () => {
    const s = new Session();
    s.start("Check both");
    s.say("I'll ask two.");
    let first = "";
    s.tool(spawn("s1"), {}, () => { s.tool(spawn("s2"), {}, () => {
      s.note("Spawned subagent Audit (Codex).", "a");
      s.note("Spawned subagent Lint (Codex).", "b");
    }); first = "done"; });
    expect(first).toBe("done");
    s.say("Waiting on them.");
    s.tool(call("wait", { title: "wait_subagent" }));
    s.tool(send("m1"), {}, () => void s.note("Resumed subagent Audit (Codex).", "a"));
    s.tool(send("m2"), {}, () => void s.note("Messaged subagent Lint (Codex).", "b"));
    s.say(LONG);
    expect(s.shape()).toEqual([
      "user:Check both", "agent:I'll ask two.", "cards(Spawned Spawned)", "agent:Waiting on them.", "work(wait)",
      "cards(Resumed)", "cards(Messaged)", "agent:long",
    ]);
    s.end();
    expect(s.shape()).toEqual([
      "user:Check both", "agent:I'll ask two.", "cards(Spawned Spawned)", "work(commentary wait) 63s", "cards(Resumed)",
      "cards(Messaged)", "agent:long",
    ]);
    // The first card of the resumed one knows its run was over there.
    const cards = s.items().find((item) => item.kind === "subagents")!;
    expect(cards.kind === "subagents" && cards.group.notices.map((row) => row.until !== undefined)).toEqual([true, false]);
    s.reloaded();
  });

  it("puts small notices in the work and leaves the rest where they happened", () => {
    const s = new Session();
    s.start("Go on");
    s.tool(call("one"));
    s.note("Nudged the agent to consult the advisor (repeating tool calls).");
    s.say(LONG);
    s.note("Usage pacing is ahead (+18 pts on 5-hour, 42% used) — told the agent.");
    s.tool(call("two"));
    const compacting = s.note("Compacting context...", undefined, { kind: "Compaction", active: true });
    s.rewrite(compacting, notice("Context compacted.", undefined, { kind: "Compaction", active: false }));
    s.note("Followed the agent into worktree fix.");
    s.tool(call("three"));
    s.say("Done.");
    const shape = [
      "user:Go on", "work(one notice)", "agent:long", "work(notice two)", "notice:Context compacted.",
      "notice:Followed the agent into worktree fix.", "work(three)", "agent:Done.",
    ];
    expect(s.shape()).toEqual(shape);
    s.end();
    expect(s.shape()).toEqual([...shape.slice(0, 6), "work(three) 63s", "agent:Done."]);
    s.reloaded();
  });

  it("keeps the words before a steer and before a question, and the last words of a stopped run", () => {
    const s = new Session();
    s.start("Do it");
    s.tool(call("one"));
    s.say("Using the old lexer.");
    s.steer("No, the new one");
    s.say("Switching.");
    s.tool(call("two"));
    s.say("Which name should it get?");
    s.tool(call("ask", { title: "ask_user", kind: "other" }));
    s.say("Let me rename it.");
    s.tool(call("three"));
    s.say("Renaming the rest.");
    s.note("Stopped.");
    s.end(2_000);
    expect(s.shape()).toEqual([
      "user:Do it", "work(one)", "agent:Using the old lexer.", "user:No, the new one", "work(commentary two)",
      "agent:Which name should it get?", "work(ask commentary three) 2s", "agent:Renaming the rest.", "notice:Stopped.",
    ]);
    expect(s.items().flatMap((item) => (item.kind === "activity" ? [item.block.ended] : []))).toEqual([null, null, "stopped"]);
    s.reloaded();
  });

  it("settles each run once, so a report that wakes the agent changes nothing above it", () => {
    const s = new Session();
    s.start("Delegate");
    s.tool(spawn("s1"), {}, () => void s.note("Spawned subagent Audit (Codex).", "a"));
    s.say("Waiting.");
    s.end();
    const first = s.shape();
    s.start("[m4code notice] Subagent a (Audit, Codex) reported back:\n\nAll good.");
    s.tool(call("apply"));
    s.say("Applied.");
    s.end(1_000);
    expect(s.shape()).toEqual([...first, "work(apply) 1s", "agent:Applied."]);
    s.start("Again");
    s.say("No.");
    s.end();
    s.reloaded();
  });

  it("marks the last run failed, and keeps the review's line", () => {
    const s = new Session();
    s.start("Build it");
    s.tool(call("one"));
    s.say("Built.");
    s.end();
    s.note("Reviewing the changes (Codex)...", "r", { kind: "Review", active: true });
    expect(timelineStatus(s.entries, { ...s.input(), sending: false, waiting: null, threadId: "t", threads: {} })).toEqual({ phase: "review" });
    const items = timelineItems(s.entries, { ...s.input(), ended: "failed" });
    expect(items.map((item) => (item.kind === "activity" ? item.block.ended : item.kind === "row" ? item.row.kind : item.kind))).toEqual([
      "user", "failed", "agent", "notice",
    ]);
  });
});

describe("sessions saved without notices", () => {
  const done = (entry: ToolCall, response: string): Entry => ({
    Tool: { ...entry, status: "Done", content: [{ Text: response }] },
  });

  it("gives each send_subagent_message call its card from what the host answered", () => {
    const s = new Session();
    s.entries = [
      { User: "Delegate" },
      done(spawn("s1"), "Started subagent a on Codex. Its report arrives automatically when its turn ends."),
      notice("Spawned subagent Audit (Codex).", "a"),
      done(send("m1"), "Sent to a. Its report arrives as a message when its turn ends."),
      done(send("m2"), "Queued for a: it takes it when its current turn ends. Its report arrives as a message after that."),
      { Agent: "Sent." },
    ];
    expect(s.shape()).toEqual(["user:Delegate", "cards(Spawned)", "cards(Resumed)", "cards(Messaged)", "agent:Sent."]);
  });

  it("shows a refused or unanswered call for what it is", () => {
    const s = new Session();
    s.entries = [{ User: "Delegate" }, done(send("m1"), "This session has no subagent x; list_subagents shows them."), { Tool: { ...spawn("s1"), status: "Failed" } }];
    expect(s.shape()).toEqual(["user:Delegate", "work(m1 s1)"]);
  });

  it("recovers a spawn whose notice an old host dropped", () => {
    const s = new Session();
    const answer = (id: string) => `Started subagent ${id} on Codex. Its report arrives automatically when its turn ends.`;
    s.entries = [{ User: "Both" }, done(spawn("s1"), answer("a")), done(spawn("s2"), answer("b")), notice("Spawned subagent New session (Codex).")];
    const cards = s.items().filter((item) => item.kind === "subagents");
    expect(cards.flatMap((item) => (item.kind === "subagents" ? item.group.notices.map((row) => row.threadId) : []))).toEqual(["a", "b"]);
  });
});

describe("the status", () => {
  const child = (id: string, status: ThreadSummary["status"]) => ({ id, parentId: "t", side: false, status, statusReason: null, createdAt: 1 }) as ThreadSummary;
  const base = { sending: false, waiting: null, threadId: "t", threads: {} } as const;
  const entries: Entry[] = [{ User: "Go" }, { Tool: call("one") }, { Agent: "Text" }];

  it("is one thing at a time: starting, waiting, working, then the subagents still at work", () => {
    const running = { running: true, turnStartedAt: 5, spans: [{ entryIndex: 0, startedAt: 5, endedAt: null }] };
    expect(timelineStatus(entries, { ...base, sending: true, running: true, turnStartedAt: null })).toEqual({ phase: "starting" });
    expect(timelineStatus(entries, { ...base, ...running })).toEqual({ phase: "working", startedAt: 5, work: null });
    expect(timelineStatus([...entries, { Thought: "Hm" }], { ...base, ...running })).toMatchObject({ phase: "thinking" });
    expect(timelineStatus(entries, { ...base, ...running, waiting: "question" })).toMatchObject({ phase: "question" });
    expect(timelineStatus(entries, { ...base, running: false, threads: { a: child("a", "working"), b: child("b", "idle") } }))
      .toMatchObject({ phase: "subagents", agents: [{ id: "a" }] });
    expect(timelineStatus(entries, { ...base, running: false })).toBeNull();
  });
});

describe("isProgressNote", () => {
  it("takes short plain words and longer narration, and nothing with substance", () => {
    expect(isProgressNote("Found it.")).toBe(true);
    expect(isProgressNote(`Let me check ${"the parser and its tests ".repeat(9)}`)).toBe(true);
    for (const text of [LONG, LIST, "A table:\n| a |\n|---|", "```ts\nlet a;\n```", "![shot](a.png)", "One.\n\nTwo.", "## Done", `Let me be clear: ${"it is not fixed ".repeat(14)}`]) {
      expect(isProgressNote(text), text).toBe(false);
    }
  });
});
