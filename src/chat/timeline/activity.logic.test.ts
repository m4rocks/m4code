import { describe, expect, it } from "vite-plus/test";

import type { ToolCall } from "@/protocol/ToolCall";

import {
  commandTailLines,
  diffStatsForCall,
  groupExpandedSteps,
  isFailedCommand,
  liveHeadline,
  rollingLiveSteps,
  settledHeadline,
} from "./activity.logic";
import type { ActivityStep } from "./fold.logic";

function makeCall(overrides: Partial<ToolCall> = {}): ToolCall {
  return {
    id: "c1",
    title: "Read src/a.ts",
    kind: "read",
    status: "Done",
    content: [],
    locations: [],
    subagent: null,
    details: undefined,
    ...overrides,
  };
}

function toolStep(id: string, overrides: Partial<ToolCall> = {}): Extract<ActivityStep, { kind: "tool" }> {
  return { kind: "tool", key: `tool-${id}`, index: 0, call: makeCall({ id, ...overrides }) };
}

describe("diffStatsForCall", () => {
  it("counts added and removed lines accurately without over-counting shifted lines", () => {
    const call = makeCall({
      kind: "edit",
      content: [
        {
          Diff: {
            path: "src/a.ts",
            old: "const a = 1;\nconst b = 2;\nconst c = 3;",
            new: "const a = 1;\nconst b = 20;\nconst d = 4;\nconst c = 3;",
          },
        },
      ],
    });
    expect(diffStatsForCall(call)).toEqual({ added: 2, removed: 1 });
  });

  it("returns null when a tool call carries no Diff parts", () => {
    expect(diffStatsForCall(makeCall())).toBeNull();
  });
});

describe("commandTailLines & isFailedCommand", () => {
  it("prefers stderr when a command fails and trims to the last N non-empty lines", () => {
    const failed = toolStep("cmd", {
      kind: "execute",
      status: "Failed",
      details: {
        command: "vp test",
        stdout: "running tests",
        stderr: "line 1\n\nline 2\nline 3\nline 4\n",
        output: null,
        elapsed_ms: 500,
        exit_code: 1,
        terminal_running: false,
        end_line: null,
        server: null,
        request: null,
        response: null,
      },
    });
    expect(isFailedCommand(failed)).toBe(true);
    expect(commandTailLines(failed.call, 3)).toEqual(["line 2", "line 3", "line 4"]);
  });
});

describe("headlines", () => {
  it("summarizes mutations first and highlights failed commands", () => {
    const steps: ActivityStep[] = [
      toolStep("r1", { kind: "read" }),
      toolStep("e1", { kind: "edit" }),
      toolStep("x1", { kind: "execute", status: "Failed" }),
    ];
    expect(settledHeadline(steps, false)).toBe("Edited 1 file, 1 command failed");
  });

  it("summarizes read-only turns quietly", () => {
    const steps: ActivityStep[] = [
      toolStep("r1", { kind: "read" }),
      toolStep("s1", { kind: "search" }),
    ];
    expect(settledHeadline(steps, false)).toBe("Explored 2 items");
  });

  it("shows the active running command in the live headline", () => {
    const steps: ActivityStep[] = [
      toolStep("r1", { kind: "read", status: "Done" }),
      toolStep("x1", {
        kind: "execute",
        status: "Running",
        title: "Terminal",
        details: {
          command: "vp test src/chat",
          stdout: null,
          stderr: null,
          output: null,
          elapsed_ms: null,
          exit_code: null,
          terminal_running: true,
          end_line: null,
          server: null,
          request: null,
          response: null,
        },
      }),
    ];
    expect(liveHeadline(steps, null, false)).toBe("Running vp test src/chat");
  });
});

describe("rollingLiveSteps & groupExpandedSteps", () => {
  it("keeps the active step plus the most recent completed mutation or commentary", () => {
    const steps: ActivityStep[] = [
      toolStep("r1", { kind: "read", status: "Done" }),
      toolStep("e1", { kind: "edit", status: "Done" }),
      toolStep("r2", { kind: "read", status: "Done" }),
      toolStep("x1", { kind: "execute", status: "Running" }),
    ];
    expect(rollingLiveSteps(steps).map((s) => s.key)).toEqual(["tool-e1", "tool-x1"]);
  });

  it("groups 2+ consecutive exploration steps while leaving single reads flat", () => {
    const steps: ActivityStep[] = [
      toolStep("r1", { kind: "read" }),
      toolStep("r2", { kind: "search" }),
      toolStep("e1", { kind: "edit" }),
      toolStep("r3", { kind: "read" }),
    ];
    expect(groupExpandedSteps(steps).map((e) => (e.kind === "exploration" ? `exp(${e.steps.length})` : e.step.key))).toEqual([
      "exp(2)",
      "tool-e1",
      "tool-r3",
    ]);
  });
});
