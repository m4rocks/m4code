import { describe, expect, it } from "vite-plus/test";

import type { Entry } from "@/protocol/Entry";
import type { EntryOrigin } from "@/protocol/EntryOrigin";
import type { ThreadSummary } from "@/protocol/ThreadSummary";
import type { ToolCall } from "@/protocol/ToolCall";
import type { TurnSpan } from "@/protocol/TurnSpan";

import { liveFrom, timelineItems, type FoldedItem, type FoldInput } from "./fold.logic";
import { isPassingUpdate, isProgressNote } from "./reply.logic";
import { timelineStatus } from "./status.logic";

const LONG = "The parser drops the last token whenever the input ends inside a string, because the loop that reads it returns early. ".repeat(3);
/** A plain update of a few hundred characters, too long for a note. */
const UPDATE = "The cache key leaves out the locale, so two readers get each other's page. ".repeat(4).trim();
const LIST = "Two things are wrong:\n\n- the loop returns early\n- the error is swallowed";

function call(id: string, over: Partial<ToolCall> = {}): ToolCall {
  return { id, title: `Run ${id}`, kind: "execute", status: "Running", content: [], locations: [], subagent: null, ...over };
}
const spawn = (id: string) => call(id, { title: "mcp__m4code__spawn_subagent", kind: "other" });
const send = (id: string) => call(id, { title: "mcp__m4code__send_subagent_message", kind: "other" });
const notice = (text: string, threadId?: string, event?: { kind: "Compaction" | "Handoff"; active: boolean }): Entry =>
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

  private gone = new Set<string>();

  /**
   * What holds after every step: rows are added at the end or updated in place, one status says it runs, and all that
   * may leave is a note or plain update with a newer message under it, or a work line or card that joined its neighbour. Nothing that
   * left comes back, and its words are in a work line.
   */
  private check() {
    // What the status shows is no row yet.
    const items = this.items().filter((item) => !(item.kind === "activity" && item.block.live));
    const status = timelineStatus(this.entries, { ...this.input(), sending: false, waiting: null, threadId: "t", threads: {} });
    expect(status === null).toBe(!this.running);
    if (this.running) {
      const now = items.map((item) => item.key);
      const said = this.seen.filter((item) => item.kind === "row" && item.row.kind === "agent").at(-1)?.key;
      const left = this.seen.filter((item) => !now.includes(item.key));
      const steps = items.flatMap((item) => (item.kind === "activity" ? item.block.steps : []));
      for (const item of left) {
        this.gone.add(item.key);
        if (item.kind === "activity") {
          expect(steps).toEqual(expect.arrayContaining(item.block.steps));
          continue;
        }
        if (item.kind === "subagents") {
          expect(items.flatMap((other) => (other.kind === "subagents" ? other.group.notices : []))).toEqual(expect.arrayContaining(item.group.notices));
          continue;
        }
        expect(item.kind === "row" && item.row.kind === "agent" && (isProgressNote(item.row.text) || isPassingUpdate(item.row.text, true)), item.key).toBe(true);
        expect(steps.map((step) => step.key)).toContain(item.key);
        const newest = items.filter((other) => other.kind === "row" && other.row.kind === "agent").at(-1)!.key;
        expect(item.key === said && newest === said, "the newest message stays").toBe(false);
      }
      expect(now.filter((key) => this.gone.has(key))).toEqual([]);
      const stayed = this.seen.filter((item) => !left.includes(item)).map((item) => item.key);
      expect(now.slice(0, stayed.length)).toEqual(stayed);
      // What an earlier run left is exactly as it left it.
      expect(JSON.stringify(items.slice(0, this.settled.length))).toBe(`[${this.settled.join(",")}]`);
      this.seen = items;
    }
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
    this.gone.clear();
    this.settled = this.seen.map((item) => JSON.stringify(item));
    this.running = true;
    return this.push({ User: prompt });
  }

  steer(text: string) {
    return this.push({ User: text }, { kind: "steer" });
  }

  /** A hidden prompt restarts the running turn: its span ends here and the next entry opens another. */
  restart(ms: number) {
    const spans = this.spans.map((span) => (span.endedAt === null ? { ...span, endedAt: span.startedAt + ms } : span));
    const start = spans.at(-1)!.endedAt!;
    this.spans = [...spans, { entryIndex: this.entries.length, startedAt: start, endedAt: null }];
    this.clock = start;
  }

  end(ms = 63_000) {
    this.spans = this.spans.map((span) => (span.endedAt === null ? { ...span, endedAt: span.startedAt + ms } : span));
    this.running = false;
    const before = this.seen;
    this.check();
    // Settling keeps every card, notice, bubble and message with substance, in the order it had.
    const kept = (item: FoldedItem) =>
      item.kind === "subagents" || (item.kind === "row" && !(item.row.kind === "agent" && (isProgressNote(item.row.text) || isPassingUpdate(item.row.text, true))));
    const after = this.items().map((item) => item.key);
    expect(after.filter((key) => this.gone.has(key))).toEqual([]);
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

  note(text: string, threadId?: string, event?: { kind: "Compaction" | "Handoff"; active: boolean }) {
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
      return `${item.row.kind}:${text === LONG ? "long" : text === LIST ? "list" : text === UPDATE ? "update" : text}`;
    });
  }

  /** The same rows from a conversation read back. */
  reloaded(): void {
    expect(timelineItems(JSON.parse(JSON.stringify(this.entries)), this.input())).toEqual(this.items());
  }
}

describe("a conversation replayed as it arrives", () => {
  it("keeps the newest message and every one with substance, and folds the notes before it as it goes", () => {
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
      "user:Fix the parser", "work(thought commentary read grep)", "agent:long", "work(edit)", "agent:list",
      "work(thought commentary test)", "agent:Fixed.",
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
    expect(s.shape()).toEqual(["user:Go", "work(commentary one)", "agent:Found it."]);
  });

  it("holds a talkative run to its newest message and one work line", () => {
    const s = new Session();
    s.start("Go");
    for (let at = 0; at < 20; at += 1) {
      s.say(`Checking file ${at}.`);
      s.tool(call(`read-${at}`));
      expect(s.items().filter((item) => item.kind === "row")).toHaveLength(2);
      expect(s.items().length).toBeLessThanOrEqual(4);
    }
    s.say("All fine.");
    s.end();
    expect(s.items()).toHaveLength(3);
    s.reloaded();
  });

  it("folds a longer update once a later message has substance and work was done between them", () => {
    const run = (between: (s: Session) => void, last: string) => {
      const s = new Session();
      s.start("Go");
      s.tool(call("one"));
      s.say(UPDATE);
      between(s);
      s.say(last);
      s.end();
      s.reloaded();
      return s.shape();
    };
    const work = (s: Session) => s.tool(call("two"));
    expect(run(work, LONG)).toEqual(["user:Go", "work(one commentary two) 63s", "agent:long"]);
    // The answer, then a last check.
    expect(run(work, "Done.")).toEqual(["user:Go", "work(one)", "agent:update", "work(two) 63s", "agent:Done."]);
    // Two messages of one answer.
    expect(run(() => {}, LONG)).toEqual(["user:Go", "work(one) 63s", "agent:update", "agent:long"]);
    // Work before a note between them is not work done from the update.
    expect(run((s) => { s.say("Two more."); work(s); }, LONG)).toEqual(["user:Go", "work(one)", "agent:update", "work(commentary two) 63s", "agent:long"]);
    // What came before a question is measured against the question.
    expect(run((s) => { work(s); s.say("Which one?"); s.tool(call("ask", { title: "ask_user", kind: "other" })); }, LONG))
      .toEqual(["user:Go", "work(one)", "agent:update", "work(two)", "agent:Which one?", "work(ask) 63s", "agent:long"]);
  });

  it("keeps only the latest longer update on screen while the run goes, and after it is stopped on a short note", () => {
    const s = new Session();
    s.start("Go");
    s.tool(call("a"));
    for (const id of ["b", "c", "d"]) {
      s.say(UPDATE);
      s.tool(call(id));
      expect(s.items().filter((item) => item.kind === "row" && item.row.kind === "agent")).toHaveLength(1);
    }
    s.say("Next.");
    s.tool(call("e"));
    const said = () => s.items().flatMap((item) => (item.kind === "row" && item.row.kind === "agent" ? [item.row.text] : []));
    expect(said()).toEqual([UPDATE, "Next."]);
    s.end();
    expect(said()).toEqual([UPDATE, "Next."]);
  });

  it("keeps a longer update with structure, however much follows it", () => {
    const s = new Session();
    s.start("Go");
    s.tool(call("a"));
    s.say(LIST);
    s.tool(call("b"));
    s.say(UPDATE);
    s.tool(call("c"));
    s.say(UPDATE);
    expect(s.items().flatMap((item) => (item.kind === "row" && item.row.kind === "agent" ? [item.row.text] : []))).toEqual([LIST, UPDATE]);
  });

  it("does not join a line the reader opened to the one above it, until they close it", () => {
    const s = new Session();
    s.start("Go");
    s.tool(call("one"));
    s.say("Looking.");
    s.tool(call("two"));
    s.say("Found it.");
    const shape = (...keys: string[]) => timelineItems(s.entries, { ...s.input(), isOpen: (key) => keys.includes(key) })
      .map((item) => (item.kind === "activity" ? `${item.key}${item.block.expanded ? " open" : ""}` : item.key));
    const joined = ["user-0", "work-1", "agent-4"];
    expect(shape()).toEqual(joined);
    expect(shape("fold:3")).toEqual(["user-0", "work-1", "agent-2", "work-3 open", "agent-4"]);
    // Opening the joined line keeps it joined.
    expect(shape("fold:1")).toEqual(["user-0", "work-1 open", "agent-4"]);
    s.end();
    expect(shape("fold:3")).toEqual(["user-0", "work-1", "agent-2", "work-3 open", "agent-4"]);
    expect(shape()).toEqual(joined);
  });

  it("keeps a folded note folded when a longer one after it stays above an opened line", () => {
    const s = new Session();
    s.start("Go");
    s.tool(call("one"));
    s.say("Checking the configuration.");
    s.say("Found the problem.\n\nApplying the fix.");
    s.tool(call("two"));
    s.say(LONG);
    const keys = () => timelineItems(s.entries, { ...s.input(), isOpen: (key) => key === "fold:4" }).map((item) => item.key);
    const apart = ["user-0", "work-1", "agent-3", "work-4", "agent-5"];
    expect(keys()).toEqual(apart);
    s.end();
    expect(keys()).toEqual(apart);
  });

  it("opens a line that starts with a note as one", () => {
    const s = new Session();
    s.start("Go");
    s.say("Looking.");
    s.tool(call("one"));
    s.say("Found it.");
    expect(timelineItems(s.entries, { ...s.input(), isOpen: (key) => key === "fold:2" }).map((item) => item.key)).toEqual(["user-0", "work-2", "agent-3"]);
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
      "user:Check both", "agent:I'll ask two.", "cards(Spawned Spawned)", "work(commentary wait)", "cards(Resumed)",
       "cards(Messaged)", "agent:long",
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

  it("joins the cards of subagents started with only thoughts and notes between them", () => {
    const start = (between: (s: Session) => void) => {
      const s = new Session();
      s.start("Review it");
      s.tool(call("diff"));
      s.tool(spawn("s1"), {}, () => void s.note("Spawned subagent Host (Codex).", "a"));
      between(s);
      s.tool(spawn("s2"), {}, () => void s.note("Spawned subagent Client (Codex).", "b"));
      return s;
    };
    const s = start((one) => one.think("Now the client."));
    expect(s.shape()).toEqual(["user:Review it", "work(diff)", "cards(Spawned Spawned)", "status(thought)"]);
    // A note between them is the newest message until the next one, which lets it fold.
    const noted = start((one) => { one.think("Now the client."); one.say("Starting the other."); });
    expect(noted.shape()).toEqual(["user:Review it", "work(diff)", "cards(Spawned)", "work(thought)", "agent:Starting the other.", "cards(Spawned)"]);
    noted.say("Both are running.");
    expect(noted.shape()).toEqual(["user:Review it", "work(diff)", "cards(Spawned Spawned)", "work(thought commentary)", "agent:Both are running."]);
    noted.end();
    noted.reloaded();
    // Work done between them keeps them apart, and so does a line the reader opened.
    expect(start((one) => one.tool(call("test"))).shape()).toEqual(["user:Review it", "work(diff)", "cards(Spawned)", "work(test)", "cards(Spawned)"]);
    const thought = s.entries.findIndex((entry) => "Thought" in entry);
    expect(timelineItems(s.entries, { ...s.input(), isOpen: (key) => key === `fold:${thought}` }).map((item) => item.kind))
      .toEqual(["row", "activity", "subagents", "activity", "subagents"]);
  });

  it("collapses a messaged card for a subagent already carded in the run unless tool work came between", () => {
    const s = new Session();
    s.entries = [
      { User: "Delegate" },
      { Tool: spawn("s1") },
      notice("Spawned subagent Audit (Codex).", "a"),
      { Thought: "Checking in." },
      notice("Messaged subagent Audit (Codex).", "a"),
      { Tool: call("wait", { title: "wait_subagent" }) },
      notice("Messaged subagent Audit (Codex).", "a"),
    ];
    expect(s.shape()).toEqual(["user:Delegate", "cards(Spawned)", "work(thought wait)", "cards(Messaged)"]);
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
    expect(s.items().flatMap((item) => (item.kind === "activity" ? [item.block.ended] : []))).toEqual([null, null, null]);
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

  it("joins hidden continuation spans mid-work to the run already going", () => {
    const s = new Session();
    s.start("Go");
    s.tool(call("one"));
    s.say("Checking.");
    s.tool(call("two"));
    s.restart(10_000);
    expect(s.shape()).toEqual(["user:Go", "work(one)", "agent:Checking.", "status(two)"]);
    s.think("Continuing.");
    s.say(UPDATE);
    s.tool(call("three"));
    s.restart(5_000);
    s.tool(call("four"));
    s.say(LONG);
    const live = ["user:Go", "work(one commentary two thought commentary three four)", "agent:long"];
    expect(s.shape()).toEqual(live);
    expect(s.items().find((item) => item.kind === "activity" && !item.block.live))
      .toMatchObject({ block: { durationMs: null } });
    s.reloaded();
    s.end(20_000);
    expect(s.shape()).toEqual([
      "user:Go", "work(one commentary two thought commentary three four) 35s", "agent:long",
    ]);
    s.reloaded();
  });

  it("continues through a hidden prompt entry after a step", () => {
    const entries: Entry[] = [
      { User: "Go" },
      { Tool: call("one") },
      { User: "[m4code notice] Check the progress checklist." },
      { Thought: "Next." },
      { Agent: LONG },
    ];
    const spans: TurnSpan[] = [
      { entryIndex: 0, startedAt: 0, endedAt: 1_000 },
      { entryIndex: 2, startedAt: 1_000, endedAt: 2_000 },
    ];
    const input: FoldInput = { spans, running: false };
    const items = timelineItems(entries, input);
    expect(items.map((item) => item.kind)).toEqual(["row", "activity", "row"]);
    expect(items[1]).toMatchObject({
      kind: "activity",
      block: { steps: [{ key: "tool-one" }, { key: "thought-3" }], durationMs: 2_000 },
    });
    expect(items[2]).toMatchObject({ kind: "row", row: { kind: "agent", text: LONG } });
    expect(timelineItems(JSON.parse(JSON.stringify(entries)), input)).toEqual(items);
  });

  it("keeps a trailing live continuation span in the run before it, with no closed block or duration", () => {
    const entries: Entry[] = [{ User: "Go" }, { Tool: call("one") }];
    const input: FoldInput = {
      spans: [
        { entryIndex: 0, startedAt: 0, endedAt: 1_500 },
        { entryIndex: entries.length, startedAt: 1_500, endedAt: null },
      ],
      running: true,
      turnStartedAt: 1_500,
    };
    expect(liveFrom(entries, input)).toBe(0);
    const items = timelineItems(entries, input);
    expect(items.map((item) => item.kind)).toEqual(["row", "activity"]);
    expect(items[1]).toMatchObject({
      kind: "activity",
      block: { live: true, durationMs: null, steps: [{ key: "tool-one" }] },
    });
    expect(timelineItems(JSON.parse(JSON.stringify(entries)), input)).toEqual(items);
  });

  it("starts a new run when a visible user steer span arrives mid-work", () => {
    const entries: Entry[] = [
      { User: "Do it" },
      { Tool: call("one") },
      { Thought: "Working." },
      { User: "No, the new one" },
      { Thought: "Switching." },
      { Tool: call("two") },
      { Agent: LONG },
    ];
    const origins: (EntryOrigin | null)[] = [null, null, null, { kind: "steer" }, null, null, null];
    const spans: TurnSpan[] = [
      { entryIndex: 0, startedAt: 0, endedAt: 1_000 },
      { entryIndex: 3, startedAt: 1_000, endedAt: 2_000 },
    ];
    const items = timelineItems(entries, { spans, origins, running: false });
    expect(items.map((item) => item.kind)).toEqual(["row", "activity", "row", "activity", "row"]);
    expect(items[1]).toMatchObject({
      kind: "activity",
      block: { durationMs: 1_000, steps: [{ key: "tool-one" }, { key: "thought-2" }] },
    });
    expect(items[2]).toMatchObject({ kind: "row", row: { kind: "user", text: "No, the new one", origin: { kind: "steer" } } });
    expect(items[3]).toMatchObject({
      kind: "activity",
      block: { durationMs: 1_000, steps: [{ key: "thought-4" }, { key: "tool-two" }] },
    });
    expect(items[4]).toMatchObject({ kind: "row", row: { kind: "agent", text: LONG } });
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
      { Tool: call("wait", { title: "wait_subagent" }) },
      done(send("m2"), "Queued for a: it takes it when its current turn ends. Its report arrives as a message after that."),
      { Agent: "Sent." },
    ];
    expect(s.shape()).toEqual([
      "user:Delegate", "cards(Spawned)", "cards(Resumed)", "work(wait)", "cards(Messaged)", "agent:Sent.",
    ]);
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

describe("isPassingUpdate", () => {
  it("takes plain paragraphs of substance once replaced, shorter ones at once, and nothing with structure", () => {
    expect(isPassingUpdate(UPDATE, true)).toBe(true);
    expect(isPassingUpdate("One.\n\nTwo.", false)).toBe(true);
    expect(isPassingUpdate(UPDATE, false)).toBe(false);
    expect(isPassingUpdate("word ".repeat(120), true)).toBe(false);
    const lead = "Here are the results.\n\n";
    for (const text of [
      LIST, "| a |\n|---|", "Package | Status\n--- | ---\nAPI | Failed", "```ts\nlet a;\n```", "~~~\nlet a;\n~~~", "![shot](a.png)", "![shot][a]", "![shot]",
      "## Done", "Done\n===", "Done\n---", "1) The loop\n2) The error", "> It failed",
    ]) {
      expect(isPassingUpdate(`${lead}${text}`, true), text).toBe(false);
    }
    expect(isPassingUpdate(`${lead}The a--b case -- and x == y || z -- passes.`, true)).toBe(true);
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
