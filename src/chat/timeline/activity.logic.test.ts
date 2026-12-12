import { describe, expect, it } from "vite-plus/test";

import type { ToolCall } from "@/protocol/ToolCall";

import { editedFiles, settledHeadline } from "./activity.logic";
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
    expect(settledHeadline(steps, false)).toBe("Edited 2 files, ran 2 commands");
  });

  it("names each edited file once, with its line counts summed", () => {
    expect(editedFiles(steps).map(({ path, stats }) => [path, stats])).toEqual([
      ["/a.ts", { added: 2, removed: 1 }],
      ["/b.ts", { added: 1, removed: 0 }],
    ]);
  });
});
