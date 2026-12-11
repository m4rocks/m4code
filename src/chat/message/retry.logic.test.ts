import { describe, expect, it } from "vite-plus/test";

import type { ConfigOption } from "@/protocol/ConfigOption";
import type { Effort } from "@/protocol/Effort";

import {
  buildRetryPrompt,
  nextThinkingLevel,
  stripRetryPrefix,
  thoughtLevelOption, withHarnessOptions } from "./retry.logic";

const thoughtOption = (current: string, choices: [string, string][]): ConfigOption => ({
  id: "thought_level",
  name: "Thinking",
  category: "thought_level",
  current,
  choices,
});

const LEVELS: [string, string][] = [
  ["default", "Default"],
  ["low", "Low"],
  ["medium", "Medium"],
  ["high", "High"],
];

describe("thoughtLevelOption", () => {
  it("finds the option by id", () => {
    expect(thoughtLevelOption([thoughtOption("low", LEVELS)])?.id).toBe("thought_level");
  });

  it("falls back to the ACP category", () => {
    const option = { ...thoughtOption("low", LEVELS), id: "effort" };
    expect(thoughtLevelOption([option])?.id).toBe("effort");
  });

  it("returns null when the agent offers no thinking levels", () => {
    expect(thoughtLevelOption([])).toBeNull();
    expect(
      thoughtLevelOption([{ ...thoughtOption("low", LEVELS), id: "reasoning", category: "model" }]),
    ).toBeNull();
  });
});

describe("nextThinkingLevel", () => {
  it("steps up one level, skipping the default", () => {
    expect(nextThinkingLevel([thoughtOption("low", LEVELS)])).toEqual({
      kind: "higher",
      level: { id: "thought_level", category: "thought_level", value: "medium", label: "Medium" },
    });
    expect(nextThinkingLevel([thoughtOption("medium", LEVELS)])).toEqual({
      kind: "higher",
      level: { id: "thought_level", category: "thought_level", value: "high", label: "High" },
    });
  });

  it("starts from medium when the current value is unknown", () => {
    expect(nextThinkingLevel([thoughtOption("mystery", LEVELS)])).toMatchObject({
      kind: "higher",
      level: { value: "high" },
    });
  });

  it("reports the top level as the maximum", () => {
    expect(nextThinkingLevel([thoughtOption("high", LEVELS)])).toEqual({ kind: "at-max" });
  });

  it("reports a missing option as unsupported", () => {
    expect(nextThinkingLevel([])).toEqual({ kind: "unsupported" });
    expect(
      nextThinkingLevel([thoughtOption("low", [["default", "Default"]])]),
    ).toEqual({ kind: "unsupported" });
  });
});

describe("stripRetryPrefix", () => {
  it("leaves an ordinary prompt alone", () => {
    expect(stripRetryPrefix("Fix the build")).toBe("Fix the build");
  });

  it("removes one prefix", () => {
    expect(stripRetryPrefix("Please retry this request:\n\nFix the build")).toBe("Fix the build");
  });

  it("removes stacked prefixes", () => {
    expect(
      stripRetryPrefix(
        "Please retry this request with higher thinking:\n\nPlease retry this request:\n\nFix the build",
      ),
    ).toBe("Fix the build");
  });

  it("removes a quoted prefix", () => {
    expect(stripRetryPrefix("> Please retry this request:\n>\n> Fix the build")).toBe("Fix the build");
  });
});

describe("buildRetryPrompt", () => {
  it("frames a plain retry", () => {
    expect(buildRetryPrompt("Fix the build", false)).toBe("Please retry this request:\n\nFix the build");
  });

  it("frames a retry with higher thinking", () => {
    expect(buildRetryPrompt("Fix the build", true)).toBe(
      "Please retry this request with higher thinking:\n\nFix the build",
    );
  });

  it("does not stack when retrying a retried prompt", () => {
    const once = buildRetryPrompt("Fix the build", false);
    expect(buildRetryPrompt(once, true)).toBe(
      "Please retry this request with higher thinking:\n\nFix the build",
    );
  });
});


describe("withHarnessOptions", () => {
  const harness = { efforts: ["low", "medium", "high"] as Effort[], models: [{ id: "opus", name: "Opus" }, { id: "sonnet", name: "Sonnet" }] };
  const label = (effort: Effort) => effort.toUpperCase();

  it("gives a session with no live config the harness's levels and models, at the thread's own", () => {
    const config = withHarnessOptions([], harness, { effort: "medium", model: "opus" }, label);
    expect(nextThinkingLevel(config)).toEqual({
      kind: "higher",
      level: { id: "thought_level", category: "thought_level", value: "high", label: "HIGH" },
    });
    expect(config.find((option) => option.category === "model")?.current).toBe("opus");
  });

  it("leaves a live session's own options alone", () => {
    const live = [{ id: "thought_level", name: "Thinking", category: "thought_level", current: "low", choices: [["low", "Low"]] as [string, string][] }];
    const config = withHarnessOptions(live, harness, { effort: "high", model: "opus" }, label);
    expect(config.filter((option) => option.category === "thought_level")).toEqual(live);
  });

  it("filters a live session's model choices to the harness's allowed catalog", () => {
    const live = [
      {
        id: "model",
        name: "Model",
        category: "model",
        current: "opus",
        choices: [
          ["opus", "Opus"],
          ["sonnet", "Sonnet"],
          ["haiku", "Haiku"],
        ] as [string, string][],
      },
    ];
    const config = withHarnessOptions(live, harness, { effort: "high", model: "opus" }, label);
    expect(config.find((option) => option.category === "model")?.choices).toEqual([
      ["opus", "Opus"],
      ["sonnet", "Sonnet"],
    ]);
  });
});
