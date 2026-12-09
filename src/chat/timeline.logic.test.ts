import { describe, expect, it } from "vitest";

import type { Checkpoint } from "@/protocol/Checkpoint";
import type { Entry } from "@/protocol/Entry";
import type { ToolCall } from "@/protocol/ToolCall";

import {
  buildTimeline,
  checkpointForEntry,
  collectTurnOutline,
  turnPreview,
  lastUserIndex,
  summarizeTools,
  toolAction,
  thoughtPreview,
  toolLocations,
  toolOutput,
  userOrdinal,
  userPromptText,
} from "./timeline.logic";

function tool(id: string, kind: string, status: ToolCall["status"] = "Done"): ToolCall {
  return { id, title: `${kind} ${id}`, kind, status, content: [], locations: [], subagent: null };
}

function checkpoint(ordinal: number, entryIndex: number): Checkpoint {
  return { ordinal, gitRef: `refs/${ordinal}`, entryIndex, createdAt: ordinal, prompt: `turn ${ordinal}` };
}

describe("toolAction", () => {
  it("maps ACP's kinds", () => {
    expect(toolAction("read")).toBe("read");
    expect(toolAction("edit")).toBe("edit");
    expect(toolAction("execute")).toBe("execute");
    expect(toolAction("search")).toBe("search");
    expect(toolAction("fetch")).toBe("fetch");
    expect(toolAction("think")).toBe("think");
  });

  it("treats the other kind and unknown kinds as tools", () => {
    expect(toolAction("other")).toBe("other");
    expect(toolAction("Telepathy")).toBe("other");
  });

  it("counts the write-ish synonyms as edits", () => {
    expect(toolAction("write")).toBe("edit");
    expect(toolAction("Execute")).toBe("execute");
  });
});

describe("summarizeTools", () => {
  it("has no summary without calls", () => {
    expect(summarizeTools([])).toEqual({ summary: "", failed: false });
  });

  it("names a single action", () => {
    expect(summarizeTools([tool("a", "read")]).summary).toBe("Read 1 file");
    expect(summarizeTools([tool("a", "execute")]).summary).toBe("Ran 1 command");
    expect(summarizeTools([tool("a", "think")]).summary).toBe("Thought");
  });

  it("joins two actions with the loudest first", () => {
    const calls = [tool("a", "read"), tool("b", "read"), tool("c", "execute")];
    expect(summarizeTools(calls).summary).toBe("Ran 1 command and read 2 files");
  });

  it("keeps only the two loudest actions", () => {
    const calls = [tool("a", "other"), tool("b", "search"), tool("c", "read"), tool("d", "edit")];
    expect(summarizeTools(calls).summary).toBe("Changed 1 file and read 1 file");
  });

  it("reports a failure", () => {
    expect(summarizeTools([tool("a", "read"), tool("b", "execute", "Failed")]).failed).toBe(true);
    expect(summarizeTools([tool("a", "read")]).failed).toBe(false);
  });
});

describe("buildTimeline", () => {
  it("folds consecutive tool calls and thoughts into one work group", () => {
    const entries: Entry[] = [
      { User: "do it" },
      { Thought: "planning" },
      { Tool: tool("a", "read") },
      { Tool: tool("b", "execute") },
      { Agent: "done" },
    ];
    const rows = buildTimeline(entries);
    expect(rows.map((row) => row.kind)).toEqual(["user", "work", "agent"]);
    const work = rows[1];
    expect(work.kind === "work" && work.items).toHaveLength(3);
    expect(work.kind === "work" && work.summary).toBe("Ran 1 command and read 1 file");
  });

  it("starts a new group after a message", () => {
    const entries: Entry[] = [
      { Tool: tool("a", "read") },
      { Agent: "thinking out loud" },
      { Tool: tool("b", "read") },
    ];
    const rows = buildTimeline(entries);
    expect(rows.map((row) => row.kind)).toEqual(["work", "agent", "work"]);
  });

  it("summarizes a group of thoughts only", () => {
    const rows = buildTimeline([{ Thought: "one" }, { Thought: "two" }]);
    expect(rows).toHaveLength(1);
    expect(rows[0].kind === "work" && rows[0].summary).toBe("Thought (×2)");
    expect(rows[0].kind === "work" && rows[0].live).toBe(false);
  });

  it("marks a group with a running call as live", () => {
    const rows = buildTimeline([{ Tool: tool("a", "read", "Running") }]);
    expect(rows[0].kind === "work" && rows[0].live).toBe(true);
  });

  it("numbers user messages by their position in the conversation", () => {
    const entries: Entry[] = [
      { User: "first" },
      { Agent: "reply" },
      { User: "second" },
    ];
    const rows = buildTimeline(entries);
    const users = rows.filter((row) => row.kind === "user");
    expect(users.map((row) => row.kind === "user" && row.ordinal)).toEqual([0, 1]);
  });

  it("keeps notices and workspace boundaries as their own rows", () => {
    const entries: Entry[] = [
      { Notice: { text: "Compacting", error: false, event: { kind: "Compaction", active: true } } },
      { WorkspaceBoundary: "moved to another worktree" },
      { Notice: { text: "It broke", error: true } },
    ];
    const rows = buildTimeline(entries);
    expect(rows.map((row) => row.kind)).toEqual(["notice", "boundary", "notice"]);
    expect(rows[0].kind === "notice" && rows[0].event?.kind).toBe("Compaction");
    expect(rows[2].kind === "notice" && rows[2].event).toBeNull();
  });
});

describe("user message helpers", () => {
  const entries: Entry[] = [
    { User: "first" },
    { Tool: tool("a", "read") },
    { Agent: "reply" },
    { User: "second" },
    { Agent: "reply 2" },
  ];

  it("counts the ordinals", () => {
    expect(userOrdinal(entries, 0)).toBe(0);
    expect(userOrdinal(entries, 3)).toBe(1);
  });

  it("finds the prompt a turn came from", () => {
    expect(lastUserIndex(entries, 2)).toBe(0);
    expect(lastUserIndex(entries, 4)).toBe(3);
    expect(userPromptText(entries, 4)).toBe("second");
    expect(lastUserIndex([{ Agent: "x" }], 0)).toBeNull();
    expect(userPromptText([{ Agent: "x" }], 0)).toBeNull();
  });
});

describe("checkpointForEntry", () => {
  it("prefers the exact turn", () => {
    expect(checkpointForEntry([checkpoint(0, 0), checkpoint(1, 2)], 2)?.ordinal).toBe(1);
  });

  it("falls back to the closest earlier turn", () => {
    expect(checkpointForEntry([checkpoint(0, 0), checkpoint(1, 2)], 1)?.ordinal).toBe(0);
  });

  it("has nothing before the first checkpoint", () => {
    expect(checkpointForEntry([checkpoint(1, 4)], 2)).toBeNull();
    expect(checkpointForEntry([], 0)).toBeNull();
  });
});

describe("tool details", () => {
  it("deduplicates locations", () => {
    const call: ToolCall = {
      ...tool("a", "read"),
      locations: [
        ["src/a.ts", 4],
        ["src/a.ts", 4],
        ["src/b.ts", null],
      ],
    };
    expect(toolLocations(call)).toEqual([
      { path: "src/a.ts", line: 4 },
      { path: "src/b.ts", line: null },
    ]);
  });

  it("joins stdout and stderr", () => {
    const call: ToolCall = {
      ...tool("a", "execute"),
      details: {
        command: "ls",
        stdout: "a\nb",
        stderr: "warn",
        output: "ignored",
        elapsed_ms: 4,
        exit_code: 0,
        terminal_running: false,
        end_line: null,
        server: null,
        request: null,
        response: null,
      },
    };
    expect(toolOutput(call)).toBe("a\nb\nwarn");
  });

  it("falls back to a plain output field", () => {
    const call: ToolCall = {
      ...tool("a", "read"),
      details: {
        command: null,
        stdout: null,
        stderr: null,
        output: "file text",
        elapsed_ms: null,
        exit_code: null,
        terminal_running: false,
        end_line: null,
        server: null,
        request: null,
        response: null,
      },
    };
    expect(toolOutput(call)).toBe("file text");
    expect(toolOutput(tool("b", "read"))).toBeNull();
  });
});

describe("thoughtPreview", () => {
  it("takes the first line as the preview", () => {
    expect(thoughtPreview("Planning the change\n\nMore detail")).toBe("Planning the change");
  });

  it("strips the markdown that a one-liner cannot show", () => {
    expect(thoughtPreview("**Bold** and `code` and [a link](https://example.com)")).toBe(
      "Bold and code and a link",
    );
    expect(thoughtPreview("## Heading")).toBe("Heading");
    expect(thoughtPreview("- bullet point")).toBe("bullet point");
  });

  it("clips a long thought", () => {
    expect(thoughtPreview("x".repeat(200))).toBe(`${"x".repeat(120)}…`);
  });

  it("has nothing to show for an empty thought", () => {
    expect(thoughtPreview("\n\n  \n")).toBe("");
  });
});

describe("user entries the reader did not write", () => {
  const report = [
    "[m4code subagent report]",
    "id: c1",
    "harness: codex",
    "title: Fix login",
    "state: completed",
    "note: Your subagent's turn ended.",
    "",
    "Done.",
  ].join("\n");

  it("draws a subagent report as its own card, not as the user's words", () => {
    const rows = buildTimeline([{ User: "do it" }, { User: report }, { Agent: "ok" }]);
    expect(rows.map((row) => row.kind)).toEqual(["user", "report", "agent"]);
    const card = rows[1];
    expect(card.kind === "report" && card.report.id).toBe("c1");
    expect(card.kind === "report" && card.report.state).toBe("completed");
  });

  it("draws nothing for a hidden system prompt", () => {
    const rows = buildTimeline([
      { User: "hello" },
      { User: "[m4code notice]\nusage limit reached" },
      { Agent: "hi" },
    ]);
    expect(rows.map((row) => row.kind)).toEqual(["user", "agent"]);
  });

  it("shows only what the user typed in a hand-off", () => {
    const handoff = `You are taking over work from a Claude Code session in this folder.
<conversation>
old steps
</conversation>

User's next message:
carry on`;
    const rows = buildTimeline([{ User: handoff }]);
    expect(rows[0].kind === "user" && rows[0].text).toBe("carry on");
  });

  it("finds the prompt a turn came from without stopping at a report", () => {
    const entries: Entry[] = [{ User: "the ask" }, { User: report }, { Agent: "done" }];
    expect(lastUserIndex(entries, 2)).toBe(0);
    expect(userPromptText(entries, 2)).toBe("the ask");
  });

  describe("the turn outline", () => {
    it("numbers the reader's own prompts and skips what it did not type", () => {
      const entries = [
        { User: "first question" },
        { Agent: "an answer" },
        { Tool: { title: "Read", kind: "read", status: "Completed", locations: [] } },
        { User: "second\nwith a second line" },
      ] as unknown as Entry[];
      expect(collectTurnOutline(entries)).toEqual([
        { turn: 1, index: 0, preview: "first question" },
        { turn: 2, index: 3, preview: "second" },
      ]);
    });

    it("reads a hidden system prompt and a subagent's report as not a turn", () => {
      const entries = [
        { User: "mine" },
        { User: "[m4code notice]\ncompacting now" },
        { User: "[m4code subagent report]\nid: c1\nharness: claude\ntitle: Child\nstate: completed\n\nthe result" },
      ] as unknown as Entry[];
      expect(collectTurnOutline(entries).map((item) => item.preview)).toEqual(["mine"]);
    });

    it("previews one line, collapsed and cut at 72 characters with an ellipsis", () => {
      expect(turnPreview("  spaced   out  \n\nsecond line")).toBe("spaced out");
      const long = "x".repeat(80);
      expect(turnPreview(long)).toBe(`${"x".repeat(72)}…`);
      expect(turnPreview("   ")).toBe("(empty message)");
    });
  });
});
