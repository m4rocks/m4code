import { describe, expect, it } from "vite-plus/test";

import type { Entry } from "@/protocol/Entry";
import type { ToolCall } from "@/protocol/ToolCall";

import { matchesForFolded } from "../find/find.logic";
import { foldKey, foldTurns, turnTiming, type FoldedItem } from "./fold.logic";
import { buildTimeline } from "./timeline.logic";

function tool(id: string, status: ToolCall["status"] = "Done", kind = "read"): Entry {
  return { Tool: { id, title: `Read ${id}`, kind, status, content: [], locations: [] } as unknown as ToolCall };
}

/** Compact structural snapshot for assertions. */
function shape(items: FoldedItem[]): string[] {
  return items.map((item) => {
    if (item.kind === "activity") {
      const state = item.block.live ? "live" : item.block.stopped ? "stopped" : "done";
      const open = item.block.expanded ? "+" : "";
      const kinds = item.block.steps.map((s) => s.kind).join(",");
      return `activity:${state}${open}[${kinds}]`;
    }
    if (item.kind === "waiting") {
      return `waiting:${item.label}`;
    }
    return item.row.kind === "agent" ? `agent:${item.row.text}` : item.row.kind;
  });
}

const closed = { spans: [], running: false, turnStartedAt: null, isOpen: () => false };

describe("foldTurns", () => {
  const entries: Entry[] = [
    { User: "fix it" },
    { Agent: "Looking." },
    tool("a"),
    { Thought: "hmm" },
    { Agent: "Fixed it." },
    { User: "thanks" },
    { Agent: "Any time." },
  ];

  it("folds mid-turn commentary and steps into one ActivityBlock in single layout (default)", () => {
    const items = foldTurns(buildTimeline(entries), closed);
    expect(shape(items)).toEqual([
      "user",
      "activity:done[commentary,tool,thought]",
      "agent:Fixed it.",
      // Answer-only turns have no activity block.
      "user",
      "agent:Any time.",
    ]);
  });

  it("keeps every agent message outside and splits work into strips in split layout", () => {
    const items = foldTurns(buildTimeline(entries), { ...closed, layout: "split" });
    expect(shape(items)).toEqual([
      "user",
      "agent:Looking.",
      "activity:done[tool,thought]",
      "agent:Fixed it.",
      "user",
      "agent:Any time.",
    ]);
  });

  it("expands activity blocks when opened by key or while Find in Session is active", () => {
    const open = foldTurns(buildTimeline(entries), { ...closed, isOpen: (key) => key === foldKey(0) });
    expect(shape(open).slice(0, 3)).toEqual([
      "user",
      "activity:done+[commentary,tool,thought]",
      "agent:Fixed it.",
    ]);

    const found = foldTurns(buildTimeline(entries), { ...closed, unfoldAll: true });
    expect(shape(found)[1]).toBe("activity:done+[commentary,tool,thought]");
    expect(matchesForFolded(found, "Looking.")).toEqual([1]);
    expect(matchesForFolded(found, "hmm")).toEqual([1]);
  });

  it("never moves an agent message into a block while live, and appends a Waiting row", () => {
    const fold = (count: number) =>
      shape(foldTurns(buildTimeline(entries.slice(0, count)), { ...closed, running: true, turnStartedAt: 1_000 }));
    expect(fold(2)).toEqual(["user", "agent:Looking.", "waiting:Waiting…"]);
    // The next tool call starts a block under the words, which stay where they were.
    expect(fold(3)).toEqual(["user", "agent:Looking.", "activity:live[tool]"]);
    expect(fold(5)).toEqual([
      "user",
      "agent:Looking.",
      "activity:done[tool,thought]",
      "agent:Fixed it.",
      "waiting:Waiting…",
    ]);
  });

  it("does not append a Waiting row when an active compaction notice is already at the tail", () => {
    const compacting: Entry[] = [
      { User: "go" },
      tool("a"),
      { Notice: { text: "Compacting…", error: false, event: { kind: "Compaction", active: true } } },
    ];
    const live = foldTurns(buildTimeline(compacting), {
      ...closed,
      running: true,
      turnStartedAt: 1_000,
    });
    expect(shape(live)).toEqual(["user", "activity:done[tool]", "notice"]);
  });

  it("marks the trailing activity block live while tools/thoughts are running", () => {
    const live = foldTurns(buildTimeline(entries.slice(0, 4)), {
      ...closed,
      running: true,
      turnStartedAt: 1_000,
    });
    expect(shape(live)).toEqual(["user", "agent:Looking.", "activity:live[tool,thought]"]);
    const block = live[2]!;
    expect(block.kind === "activity" && block.block.startedAt).toBe(1_000);
    expect(block.kind === "activity" && block.block.streaming).toBe(true);
  });

  it("emits an empty live activity block at key turn-<start> when the host just started the turn", () => {
    const live = foldTurns(buildTimeline([{ User: "go" }]), {
      ...closed,
      running: true,
      turnStartedAt: 2_000,
    });
    expect(shape(live)).toEqual(["user", "activity:live[]"]);
    expect(live[1]!.key).toBe("turn-0");
  });

  it("leaves the last turn settled while the session is only starting (queued message)", () => {
    const spans = [{ entryIndex: 0, startedAt: 1_000, endedAt: 43_000 }];
    const starting = foldTurns(buildTimeline(entries.slice(0, 5)), {
      ...closed,
      spans,
      running: true,
      turnStartedAt: null,
    });
    expect(shape(starting)).toEqual([
      "user",
      "activity:done[commentary,tool,thought]",
      "agent:Fixed it.",
    ]);
    const block = starting[1]!;
    expect(block.kind === "activity" && block.block.durationMs).toBe(42_000);
  });

  it("does not fold words before a steer while the covering run is still open", () => {
    const steered: Entry[] = [
      { User: "fix it" },
      tool("a"),
      { Agent: "On it." },
      { User: "also the docs" },
      tool("b", "Running"),
    ];
    const spans = [{ entryIndex: 0, startedAt: 1_000, endedAt: null }];
    const timestamps = [1_000, null, null, 5_000, null];
    const live = foldTurns(buildTimeline(steered), {
      ...closed,
      spans,
      timestamps,
      running: true,
      turnStartedAt: 1_000,
    });
    expect(shape(live)).toEqual([
      "user",
      "activity:done[tool]",
      "agent:On it.",
      "user",
      "activity:live[tool]",
    ]);
  });

  it("folds the words before a steer once the run ends, when the agent answered after it", () => {
    const steered: Entry[] = [
      { User: "fix it" },
      tool("a"),
      { Agent: "On it." },
      { User: "also the docs" },
      tool("b"),
      { Agent: "Both done." },
    ];
    const origins = [null, null, null, { kind: "steer" } as const, null, null];
    const rows = buildTimeline(steered, undefined, origins);
    expect(shape(foldTurns(rows, closed))).toEqual([
      "user",
      "activity:done[tool,commentary]",
      "user",
      "activity:done[tool]",
      "agent:Both done.",
    ]);
    // Without anything said after the steer, the words before it are still the last answer.
    const quiet = buildTimeline(steered.slice(0, 5), undefined, origins);
    expect(shape(foldTurns(quiet, closed)).slice(0, 2)).toEqual(["user", "activity:done[tool]"]);
    expect(shape(foldTurns(quiet, closed))[2]).toBe("agent:On it.");
  });

  it("keeps notices and subagent reports outside activity blocks in exact chronological order", () => {
    const report = "[m4code subagent report]\nid: sub-1\nharness: codex\ntitle: Audit\nstate: completed\n\nAll good.";
    const turn: Entry[] = [
      { User: "go" },
      tool("a"),
      { User: report },
      { Notice: { text: "Context compacted.", error: false, event: { kind: "Compaction", active: false } } },
      tool("b", "Done", "edit"),
      { Agent: "Done." },
    ];
    expect(shape(foldTurns(buildTimeline(turn), closed))).toEqual([
      "user",
      "activity:done[tool]",
      "report",
      "notice",
      "activity:done[tool]",
      "agent:Done.",
    ]);
  });

  it("marks stopped turns and keeps the Stopped notice visible", () => {
    const stopped: Entry[] = [
      { User: "go" },
      tool("a"),
      { Agent: "Halfway" },
      { Notice: { text: "Stopped.", error: false, event: null } },
    ];
    const timed = { ...closed, spans: [{ entryIndex: 0, startedAt: 0, endedAt: 12_000 }] };
    expect(shape(foldTurns(buildTimeline(stopped), timed))).toEqual([
      "user",
      "activity:stopped[tool]",
      "agent:Halfway",
      "notice",
    ]);
  });
});

describe("turnTiming", () => {
  it("sums only the turn's own spans, ignoring idle gaps between them", () => {
    const spans = [
      { entryIndex: 0, startedAt: 1_000, endedAt: 6_000 },
      { entryIndex: 2, startedAt: 100_000, endedAt: 104_000 },
    ];
    expect(turnTiming(0, 5, spans)).toEqual({ startedAt: 1_000, endedAt: 104_000, durationMs: 9_000 });
  });
});
