import { describe, expect, it } from "vite-plus/test";

import type { ToolCall } from "@/protocol/ToolCall";

import { failedSteps, noticeSummary, workSummary } from "./activity.logic";
import type { ActivityStep } from "./fold.logic";

function step(index: number, call: Partial<ToolCall>): ActivityStep {
  return {
    kind: "tool",
    key: `t${index}`,
    index,
    call: { id: `c${index}`, title: "", kind: "edit", status: "Done", content: [], locations: [], subagent: null, ...call },
  };
}

const edit = (index: number, path: string, before: string, after: string) =>
  step(index, { content: [{ Diff: { path, old: before, new: after } }] });

const command = (index: number, exitCode: number) =>
  step(index, { kind: "execute", details: { command: "ls", exit_code: exitCode } as ToolCall["details"] });

describe("settled activity", () => {
  const steps = [edit(0, "/a.ts", "x", "y"), edit(1, "/a.ts", "y", "y\nz"), edit(2, "/b.ts", "", "q"), command(3, 0), command(4, 1)];

  it("counts edited files, not edits", () => {
    expect(workSummary(steps)).toBe("edited 2 files, ran 2 commands");
  });

  it("counts a command that exited with an error as failed", () => {
    expect(failedSteps(steps)).toBe(1);
  });

  it("does not count the synthetic adapter start as a tool", () => {
    const start = step(0, { id: "m4code:start:1", title: "Starting Claude Code", kind: "other" });
    const read = step(1, { kind: "read" });
    expect(workSummary([start])).toBeNull();
    expect(workSummary([start, read])).toBe("explored 1 item");
  });
});


describe("notice summary", () => {
  it("keeps first occurrence order, counts repeats and stacks each kind once", () => {
    const notice = (index: number, kind: "advisor" | "compaction", label: string): ActivityStep => ({
      kind: "notice", key: `n${index}`, index, text: label,
      notice: { kind, label, active: false, boundary: kind === "compaction" },
    });
    expect(noticeSummary([notice(0, "advisor", "advisor nudged"), command(1, 0), notice(2, "compaction", "compacted"), notice(3, "advisor", "advisor nudged")]))
      .toEqual({ kinds: ["advisor", "compaction"], text: "Advisor nudged ×2, compacted" });
    expect(noticeSummary([command(0, 0)])).toBeNull();
  });
});
