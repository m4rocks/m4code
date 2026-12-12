import { describe, expect, it } from "vite-plus/test";

import type { ToolCall } from "@/protocol/ToolCall";

import { failedSteps, workSummary } from "./activity.logic";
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
});
