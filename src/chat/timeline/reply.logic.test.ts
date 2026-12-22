import { describe, expect, it } from "vite-plus/test";

import type { Entry } from "@/protocol/Entry";
import type { ToolCall } from "@/protocol/ToolCall";

import { foldTurns, type FoldedItem } from "./fold.logic";
import { isRichMessage, isShortInterimNarration } from "./reply.logic";
import { buildTimeline } from "./timeline.logic";

function tool(id: string, title = `Read ${id}`): Entry {
  return { Tool: { id, title, kind: "read", status: "Done", content: [], locations: [] } as unknown as ToolCall };
}

function shape(items: FoldedItem[]): string[] {
  return items.map((item) => {
    if (item.kind === "activity") return `activity[${item.block.steps.map((s) => s.kind).join(",")}]`;
    if (item.kind === "subagents") return "subagents";
    return item.row.kind === "agent" ? `agent:${item.row.text.slice(0, 12)}` : item.row.kind;
  });
}

const closed = { spans: [], running: false, turnStartedAt: null, isOpen: () => false };
const long = (start: string) => `${start} ${"and the details of what changed ".repeat(16)}`;

describe("isRichMessage", () => {
  it("spots images, inline UI and tables, not plain prose", () => {
    expect(isRichMessage("Here:\n\n![Front](tools/previews/front.png)")).toBe(true);
    expect(isRichMessage('Pick one\n\n```json-render\n{"root":"a"}\n```')).toBe(true);
    expect(isRichMessage("| A | B |\n|---|---:|\n| 1 | 2 |")).toBe(true);
    expect(isRichMessage("Fixed the | pipe in the parser.")).toBe(false);
    expect(isRichMessage("Done, tests pass.")).toBe(false);
  });
});

describe("isShortInterimNarration", () => {
  it("knows progress notes from answers", () => {
    expect(isShortInterimNarration("Let me check the logs.")).toBe(true);
    expect(isShortInterimNarration("I'm running the tests now.")).toBe(true);
    expect(isShortInterimNarration("Let me know if that works.")).toBe(false);
    expect(isShortInterimNarration("The bug was in the parser.")).toBe(false);
  });
});

describe("retained replies in foldTurns", () => {
  it("keeps a report with images in view when the agent kept working after it", () => {
    const turn: Entry[] = [
      { User: "show me the truck" },
      tool("a"),
      { Agent: "Pass 2 renders:\n\n![Front](tools/previews/buran_34.png)" },
      tool("b"),
      { Agent: "Interim note." },
      tool("c"),
      { Agent: "All tests pass." },
    ];
    expect(shape(foldTurns(buildTimeline(turn), closed))).toEqual([
      "user",
      "activity[tool,tool,commentary,tool]",
      "agent:Pass 2 rende",
      "agent:All tests pa",
    ]);
  });

  it("keeps the words before a question to the user", () => {
    const turn: Entry[] = [
      { User: "go" },
      { Agent: "Two ways to do this." },
      tool("q", "mcp__m4code__ask_user"),
      tool("b"),
      { Agent: "Done the first way." },
    ];
    expect(shape(foldTurns(buildTimeline(turn), closed))).toEqual([
      "user",
      "activity[tool,tool]",
      "agent:Two ways to ",
      "agent:Done the fir",
    ]);
  });

  it.each(["update_steps", "archive_session", "close_session"])(
    "keeps a long answer followed by a short sign-off, but not across real work (%s)",
    (housekeeping) => {
      const signoff: Entry[] = [
        { User: "explain" },
        tool("a"),
        { Agent: long("The cause is") },
        tool("t", housekeeping),
        { Agent: "Anything else?" },
      ];
      expect(shape(foldTurns(buildTimeline(signoff), closed))).toEqual([
        "user",
        "activity[tool,tool]",
        "agent:The cause is",
        "agent:Anything els",
      ]);

      const worked: Entry[] = [...signoff.slice(0, 3), tool("b"), tool("c"), { Agent: "Anything else?" }];
      expect(shape(foldTurns(buildTimeline(worked), closed))).toEqual([
        "user",
        "activity[tool,commentary,tool,tool]",
        "agent:Anything els",
      ]);

      // While the turn runs, only the latest message is out, so nothing jumps around as it writes.
      const live = foldTurns(buildTimeline(signoff), { ...closed, running: true, turnStartedAt: 1 });
      expect(shape(live)).toEqual(["user", "activity[tool,commentary,tool]", "agent:Anything els"]);
    },
  );

  it("keeps a long reply a steer cut off, but not a progress note", () => {
    const origins = [null, null, null, { kind: "steer" } as const, null, null];
    const steered = (words: string): Entry[] => [
      { User: "fix it" },
      tool("a"),
      { Agent: words },
      { User: "also the docs" },
      tool("b"),
      { Agent: "Both done." },
    ];
    expect(shape(foldTurns(buildTimeline(steered(long("Fixed:")), undefined, origins), closed))).toEqual([
      "user",
      "activity[tool]",
      "agent:Fixed: and t",
      "user",
      "activity[tool]",
      "agent:Both done.",
    ]);
    expect(shape(foldTurns(buildTimeline(steered("Let me check the parser."), undefined, origins), closed))).toEqual([
      "user",
      "activity[tool,commentary]",
      "user",
      "activity[tool]",
      "agent:Both done.",
    ]);
  });
});
