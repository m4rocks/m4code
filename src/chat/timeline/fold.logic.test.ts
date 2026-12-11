import { describe, expect, it } from "vite-plus/test";

import type { Entry } from "@/protocol/Entry";
import type { ToolCall } from "@/protocol/ToolCall";

import { foldKey, foldTurns, hiddenRows, turnTiming, type FoldedItem } from "./fold.logic";
import { buildTimeline } from "./timeline.logic";

function tool(id: string, status: ToolCall["status"] = "Done"): Entry {
  return { Tool: { id, title: `Read ${id}`, kind: "read", status, content: [], locations: [] } as unknown as ToolCall };
}

/** What a reader sees: `user`, `agent:<text>`, `work`, `notice`, and the header as `header:<working|done>[+]`. */
function shape(items: FoldedItem[]): string[] {
  return items.map((item) =>
    item.kind === "turn"
      ? `header:${item.header.working ? "working" : item.header.stopped ? "stopped" : "done"}${
          item.header.working || !item.header.collapsible ? "" : item.header.expanded ? "+" : ""
        }`
      : item.row.kind === "agent"
        ? `agent:${item.row.text}`
        : item.row.kind,
  );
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

  it("folds a finished turn down to its last words under a header", () => {
    expect(shape(foldTurns(buildTimeline(entries), closed))).toEqual([
      "user",
      "header:done",
      "agent:Fixed it.",
      // An answer alone from before runs were placed has neither a time nor anything to fold: no header.
      "user",
      "agent:Any time.",
    ]);
  });

  it("shows the whole turn once its fold is opened, or while find looks through it", () => {
    const open = foldTurns(buildTimeline(entries), { ...closed, isOpen: (key) => key === foldKey(0) });
    expect(shape(open).slice(0, 5)).toEqual(["user", "header:done+", "agent:Looking.", "work", "agent:Fixed it."]);
    const found = foldTurns(buildTimeline(entries), { ...closed, unfoldAll: true });
    expect(shape(found)).toContain("agent:Looking.");
  });

  it("keeps the running turn whole, under a working header right after the message", () => {
    const live = foldTurns(buildTimeline(entries.slice(0, 5)), { ...closed, running: true, turnStartedAt: 1_000 });
    expect(shape(live)).toEqual(["user", "header:working", "agent:Looking.", "work", "agent:Fixed it."]);
    const header = live[1]!;
    expect(header.kind === "turn" && header.header.startedAt).toBe(1_000);
  });

  it("leaves the last turn folded while the session is only starting, its message still queued", () => {
    const spans = [{ entryIndex: 0, startedAt: 1_000, endedAt: 43_000 }];
    const starting = foldTurns(buildTimeline(entries.slice(0, 5)), { ...closed, spans, running: true, turnStartedAt: null });
    expect(shape(starting)).toEqual(["user", "header:done", "agent:Fixed it."]);
    const header = starting[1]!;
    expect(header.kind === "turn" && header.header.durationMs).toBe(42_000);
  });

  it("does not fold the words before a steer while the run they belong to is still going", () => {
    const steered: Entry[] = [{ User: "fix it" }, tool("a"), { Agent: "On it." }, { User: "also the docs" }, tool("b")];
    const spans = [{ entryIndex: 0, startedAt: 1_000, endedAt: null }];
    const timestamps = [1_000, null, null, 5_000, null];
    const live = foldTurns(buildTimeline(steered), { ...closed, spans, timestamps, running: true, turnStartedAt: 1_000 });
    expect(shape(live)).toEqual(["user", "work", "agent:On it.", "user", "header:working", "work"]);
  });

  it("says how long an answer alone took, with nothing to fold", () => {
    const answer: Entry[] = [{ User: "hi" }, { Agent: "Hello." }];
    const timed = { ...closed, spans: [{ entryIndex: 0, startedAt: 0, endedAt: 3_000 }] };
    const items = foldTurns(buildTimeline(answer), timed);
    expect(shape(items)).toEqual(["user", "header:done", "agent:Hello."]);
    expect(items[1]!.kind === "turn" && items[1]!.header.collapsible).toBe(false);
  });

  it("never folds a turn that was stopped or failed", () => {
    const stopped: Entry[] = [
      { User: "go" },
      tool("a"),
      { Agent: "Halfway" },
      { Notice: { text: "Stopped.", error: false, event: null } },
    ];
    const timed = { ...closed, spans: [{ entryIndex: 0, startedAt: 0, endedAt: 12_000 }] };
    expect(shape(foldTurns(buildTimeline(stopped), timed))).toEqual(["user", "header:stopped", "work", "agent:Halfway", "notice"]);
    const failed: Entry[] = [{ User: "go" }, tool("a"), { Notice: { text: "The agent exited", error: true, event: null } }];
    expect(shape(foldTurns(buildTimeline(failed), timed))).toEqual(["user", "header:done", "work", "notice"]);
  });
});

describe("hiddenRows", () => {
  it("keeps notices, a failed step after the answer, and the answer itself", () => {
    const rows = buildTimeline([
      { User: "go" },
      tool("a"),
      { Notice: { text: "Compacted.", error: false, event: null } },
      { Agent: "Done." },
      tool("b", "Failed"),
    ]).slice(1);
    const hidden = hiddenRows(rows);
    expect(rows.filter((row) => !hidden.has(row.key)).map((row) => row.kind)).toEqual(["notice", "agent", "work"]);
  });

  it("hides every step of a turn that ended without words", () => {
    const rows = buildTimeline([{ User: "go" }, tool("a"), { Thought: "done" }]).slice(1);
    expect(hiddenRows(rows).size).toBe(1);
  });
});

describe("turnTiming", () => {
  const spans = [
    { entryIndex: 0, startedAt: 1_000, endedAt: 43_000 },
    { entryIndex: 5, startedAt: 50_000, endedAt: null },
  ];

  it("measures a turn from its run's start to its end", () => {
    expect(turnTiming(0, 5, spans)).toEqual({ startedAt: 1_000, endedAt: 43_000, durationMs: 42_000 });
  });

  it("leaves a running turn without an end", () => {
    expect(turnTiming(5, Number.POSITIVE_INFINITY, spans)).toEqual({ startedAt: 50_000, endedAt: null, durationMs: null });
  });

  it("measures a steer from its own message to the end of the run it landed in", () => {
    const timestamps = [null, null, 20_000];
    expect(turnTiming(2, 5, spans, timestamps)).toEqual({ startedAt: 20_000, endedAt: 43_000, durationMs: 23_000 });
  });

  it("has nothing to say about a turn from before runs were placed", () => {
    expect(turnTiming(0, 5, [])).toEqual({ startedAt: null, endedAt: null, durationMs: null });
  });

  it("adds up the runs of a turn, not the idle time between them", () => {
    // A one-minute turn, then a ten-second turn the agent started on its own twenty minutes later.
    const runs = [
      { entryIndex: 0, startedAt: 0, endedAt: 60_000 },
      { entryIndex: 3, startedAt: 1_260_000, endedAt: 1_270_000 },
    ];
    expect(turnTiming(0, 5, runs).durationMs).toBe(70_000);
  });
});
