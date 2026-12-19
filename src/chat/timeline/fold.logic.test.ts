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
    if (item.kind === "subagents") {
      return `subagents:${item.group.notices.length}`;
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

  it("folds everything the agent did into one trace and keeps its last message out", () => {
    expect(shape(foldTurns(buildTimeline(entries), closed))).toEqual([
      "user",
      "activity:done[commentary,tool,thought]",
      "agent:Fixed it.",
      // Answer-only turns have no trace.
      "user",
      "agent:Any time.",
    ]);
  });

  it("opens the trace by key, or every trace while Find in Session looks through them", () => {
    const open = foldTurns(buildTimeline(entries), { ...closed, isOpen: (key) => key === foldKey(0) });
    expect(shape(open)[1]).toBe("activity:done+[commentary,tool,thought]");

    const found = foldTurns(buildTimeline(entries), { ...closed, unfoldAll: true });
    expect(shape(found)[1]).toBe("activity:done+[commentary,tool,thought]");
    expect(matchesForFolded(found, "Looking.")).toEqual([1]);
    expect(matchesForFolded(found, "hmm")).toEqual([1]);
  });

  it("while live, keeps the latest message in view under one live trace until a newer one replaces it", () => {
    const fold = (count: number) =>
      shape(foldTurns(buildTimeline(entries.slice(0, count)), { ...closed, running: true, turnStartedAt: 1_000 }));
    expect(fold(1)).toEqual(["user", "activity:live[]"]);
    expect(fold(2)).toEqual(["user", "activity:live[]", "agent:Looking."]);
    // A tool call after the words leaves them where they are.
    expect(fold(4)).toEqual(["user", "activity:live[tool,thought]", "agent:Looking."]);
    expect(fold(5)).toEqual(["user", "activity:live[commentary,tool,thought]", "agent:Fixed it."]);

    const live = foldTurns(buildTimeline(entries.slice(0, 4)), { ...closed, running: true, turnStartedAt: 1_000 });
    const block = live[1]!;
    expect(block.kind === "activity" && block.block.startedAt).toBe(1_000);
    expect(block.kind === "activity" && block.block.streaming).toBe(true);
    expect(live[1]!.key).toBe("turn-0");
  });

  it("leaves the last turn settled while the session is only starting (queued message)", () => {
    const spans = [{ entryIndex: 0, startedAt: 1_000, endedAt: 43_000 }];
    const starting = foldTurns(buildTimeline(entries.slice(0, 5)), { ...closed, spans, running: true, turnStartedAt: null });
    expect(shape(starting)).toEqual(["user", "activity:done[commentary,tool,thought]", "agent:Fixed it."]);
    const block = starting[1]!;
    expect(block.kind === "activity" && block.block.durationMs).toBe(42_000);
  });

  it("keeps live work above unanswered steers", () => {
    const rows = buildTimeline([{ User: "first" }, tool("a"), { User: "also" }, { User: "and" }],
      undefined, [null, null, { kind: "steer" }, { kind: "steer" }]);
    expect(shape(foldTurns(rows, { ...closed, running: true, turnStartedAt: 1 }))).toEqual([
      "user", "activity:live[tool]", "user", "user",
    ]);
  });

  it("shows Working on a follow-up that has its own run before its first output", () => {
    const rows = buildTimeline([{ User: "first" }, tool("a"), { User: "also" }],
      undefined, [null, null, { kind: "steer" }]);
    const spans = [{ entryIndex: 0, startedAt: 1, endedAt: 2 }, { entryIndex: 2, startedAt: 3, endedAt: null }];
    expect(shape(foldTurns(rows, { ...closed, spans, running: true, turnStartedAt: 3 }))).toEqual([
      "user", "activity:done[tool]", "user", "activity:live[]",
    ]);
  });

  it("marks the running trace stopped when a steer got no answer", () => {
    const rows = buildTimeline([{ User: "first" }, tool("a"), { User: "also" },
      { Notice: { text: "Stopped.", error: false, event: null } }],
      undefined, [null, null, { kind: "steer" }]);
    expect(shape(foldTurns(rows, closed))).toEqual(["user", "activity:stopped[tool]", "user", "notice"]);
  });

  it("folds the words before a steer once the agent has answered after it", () => {
    const steered: Entry[] = [
      { User: "fix it" },
      tool("a"),
      { Agent: "On it." },
      { User: "also the docs" },
      tool("b"),
      { Agent: "Both done." },
    ];
    const origins = [null, null, null, { kind: "steer" } as const, null, null];
    expect(shape(foldTurns(buildTimeline(steered, undefined, origins), closed))).toEqual([
      "user",
      "activity:done[tool,commentary]",
      "user",
      "activity:done[tool]",
      "agent:Both done.",
    ]);
    // Nothing said after the steer yet: the words before it are still the last thing the agent said.
    const quiet = foldTurns(buildTimeline(steered.slice(0, 5), undefined, origins), closed);
    expect(shape(quiet)).toEqual(["user", "activity:done[tool]", "agent:On it.", "user", "activity:done[tool]"]);
  });

  it("separates activity blocks around notices and hides duplicate subagent report notices and prompts", () => {
    const turn: Entry[] = [
      { User: "go" },
      tool("a"),
      { Notice: { text: "Spawned subagent Audit (Codex).", error: false, event: null, threadId: "sub-1" } },
      { Notice: { text: "Subagent Audit (Codex) reported back.", error: false, event: null } },
      { User: "[m4code notice] Subagent sub-1 (Audit, Codex) reported back:\n\nAll good." },
      { Notice: { text: "Context compacted.", error: false, event: { kind: "Compaction", active: false } } },
      tool("b", "Done", "edit"),
      { Agent: "Done." },
    ];
    const folded = foldTurns(buildTimeline(turn), closed);
    expect(shape(folded)).toEqual([
      "user",
      "activity:done[tool]",
      "subagents:1",
      "notice",
      "activity:done[tool]",
      "agent:Done.",
    ]);
    // Each activity segment gets its own key and foldKey so opening one does not open the other.
    const activities = folded.filter((item) => item.kind === "activity");
    expect(activities).toHaveLength(2);
    expect(activities[0]!.key).not.toBe(activities[1]!.key);
    expect(activities[0]!.block.foldKey).not.toBe(activities[1]!.block.foldKey);
  });

  it("moves the live working block after notices and settles work before them", () => {
    const turn: Entry[] = [
      { User: "fix terminal" },
      tool("read1"),
      { Agent: "Moving to a new worktree." },
      { Notice: { text: "Moved into a new worktree.", error: false, event: null } },
      { Notice: { text: "Approaching the 7-day usage limit.", error: false, event: null } },
      tool("grep", "Running", "execute"),
    ];
    const folded = foldTurns(buildTimeline(turn), { ...closed, running: true, turnStartedAt: 1_000 });
    expect(shape(folded)).toEqual([
      "user",
      "activity:done[tool]",
      "agent:Moving to a new worktree.",
      "notice",
      "notice",
      "activity:live[tool]",
    ]);

    // Even before the first tool starts after the notice, the live block sits after the notices.
    const beforePostTool = foldTurns(buildTimeline(turn.slice(0, 5)), { ...closed, running: true, turnStartedAt: 1_000 });
    expect(shape(beforePostTool)).toEqual([
      "user",
      "activity:done[tool]",
      "agent:Moving to a new worktree.",
      "notice",
      "notice",
      "activity:live[]",
    ]);
    // Key stays stable once tools arrive after the notice.
    expect(beforePostTool[5]!.key).toBe(folded[5]!.key);
  });

  it("marks stopped turns and keeps the Stopped notice after the last words", () => {
    const stopped: Entry[] = [{ User: "go" }, tool("a"), { Agent: "Halfway" }, { Notice: { text: "Stopped.", error: false, event: null } }];
    const timed = { ...closed, spans: [{ entryIndex: 0, startedAt: 0, endedAt: 12_000 }] };
    const folded = foldTurns(buildTimeline(stopped), timed);
    expect(shape(folded)).toEqual(["user", "activity:stopped[tool]", "agent:Halfway", "notice"]);
    expect(folded[1]!.kind === "activity" && folded[1]!.block.durationMs).toBe(12_000);

    // Earlier work before an earlier notice stays settled; only the block that was stopped is marked stopped.
    const splitStopped: Entry[] = [
      { User: "go" },
      tool("a"),
      { Notice: { text: "Context compacted.", error: false, event: { kind: "Compaction", active: false } } },
      tool("b"),
      { Notice: { text: "Stopped.", error: false, event: null } },
    ];
    expect(shape(foldTurns(buildTimeline(splitStopped), timed))).toEqual([
      "user",
      "activity:done[tool]",
      "notice",
      "activity:stopped[tool]",
      "notice",
    ]);
  });

  it("groups parallel subagent spawns together while keeping tool calls between spawns separate", () => {
    const spawnTool = (id: string): Entry => ({
      Tool: {
        id,
        title: "spawn_subagent",
        kind: "other",
        status: "Done",
        content: [],
        locations: [],
        subagent: null,
      } as unknown as ToolCall,
    });
    const turn: Entry[] = [
      { User: "check everything" },
      spawnTool("s1"),
      { Notice: { text: "Spawned subagent Audit A (Codex).", error: false, event: null } },
      spawnTool("s2"),
      { Notice: { text: "Spawned subagent Audit B (Antigravity).", error: false, event: null } },
      tool("read1", "Done", "read"),
      spawnTool("s3"),
      { Notice: { text: "Spawned subagent Follow-up (Claude Code).", error: false, event: null } },
      { Agent: "All checks started." },
    ];
    const folded = foldTurns(buildTimeline(turn), closed);
    expect(shape(folded)).toEqual([
      "user",
      "activity:done[tool,tool]",
      "subagents:2",
      "activity:done[tool,tool]",
      "subagents:1",
      "agent:All checks started.",
    ]);
    expect(matchesForFolded(folded, "Audit B")).toEqual([2]);
    expect(matchesForFolded(folded, "Follow-up")).toEqual([4]);
  });

  it("groups parallel m4code_spawn_subagent notices even when tool calls land between notices", () => {
    const mcpSpawn = (id: string): Entry => ({
      Tool: {
        id,
        title: "m4code_spawn_subagent",
        kind: "other",
        status: "Done",
        content: [],
        locations: [],
        subagent: null,
      } as unknown as ToolCall,
    });
    const turn: Entry[] = [
      { User: "spawn 2 subagents" },
      { Thought: "Considering subagents" },
      tool("list", "Done", "other"),
      { Thought: "Spawning subagents" },
      { Notice: { text: "Spawned subagent New session (OpenCode).", error: false, event: null, threadId: "sub-1" } },
      mcpSpawn("sp1"),
      mcpSpawn("sp2"),
      { Notice: { text: "Spawned subagent New session (OpenCode).", error: false, event: null, threadId: "sub-2" } },
      { Agent: "Spawned 2 subagents." },
    ];
    const folded = foldTurns(buildTimeline(turn), closed);
    expect(shape(folded)).toEqual([
      "user",
      "activity:done[thought,tool,thought,tool,tool]",
      "subagents:2",
      "agent:Spawned 2 subagents.",
    ]);
  });

  it("recovers both spawned subagents when a legacy host deduplicated identical New session notices", () => {
    const turn: Entry[] = [
      { User: "ok and again" },
      { Thought: "Following the pattern" },
      {
        Tool: {
          id: "sp1",
          title: "m4code_spawn_subagent",
          kind: "other",
          status: "Done",
          content: [{ Text: "Started subagent sub-1 on OpenCode. Its report arrives automatically when its turn ends." }],
          locations: [],
          subagent: null,
        } as unknown as ToolCall,
      },
      {
        Tool: {
          id: "sp2",
          title: "m4code_spawn_subagent",
          kind: "other",
          status: "Done",
          content: [{ Text: "Started subagent sub-2 on OpenCode. Its report arrives automatically when its turn ends." }],
          locations: [],
          subagent: null,
        } as unknown as ToolCall,
      },
      { Notice: { text: "Spawned subagent New session (OpenCode).", error: false, event: null } },
      { Agent: "Spawned 2 more DeepSeek free subagents." },
    ];
    const folded = foldTurns(buildTimeline(turn), closed);
    expect(shape(folded)).toEqual([
      "user",
      "activity:done[thought,tool,tool]",
      "subagents:2",
      "agent:Spawned 2 more DeepSeek free subagents.",
    ]);
    const group = folded[2]!;
    expect(group.kind === "subagents" && group.group.notices.map((n) => n.threadId)).toEqual(["sub-1", "sub-2"]);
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
