import { describe, expect, it } from "vitest";

import type { Effort } from "@/protocol/Effort";
import type { Harness } from "@/protocol/Harness";
import type { HarnessInfo } from "@/protocol/HarnessInfo";
import type { Permission } from "@/protocol/Permission";
import type { JsonValue } from "@/protocol/serde_json/JsonValue";

import {
  MODEL_DEFAULT,
  allModelChoices,
  applyTheme,
  decodeModel,
  effortLabel,
  enabledHarnesses,
  encodeModel,
  formatPairCode,
  harnessLabel,
  modelChoices,
  momentLabel,
  permissionLabel,
  readSetting,
  remainingLabel,
  settingChoice,
  settingCount,
  settingFlag,
  settingText,
  storedModel,
  themeSetting,
  toggleHarness,
} from "./settings.logic";

const settings: JsonValue = {
  harness: "codex",
  enabled_harnesses: ["claude", "codex"],
  new_session: { model: "opus", effort: "high", permission_mode: "auto" },
  text_generation_model: { harness: "claude", id: "haiku" },
  auto_compact: false,
  auto_compact_threshold: 75,
  follow_up: "steer",
  usage_display: "left",
  client: { theme: "light" },
};

const known: Harness[] = ["claude", "codex", "opencode", "antigravity"];

describe("readSetting", () => {
  it("walks dot paths", () => {
    expect(readSetting(settings, "new_session.model")).toBe("opus");
    expect(readSetting(settings, "client.theme")).toBe("light");
  });

  it("returns null for a missing or impossible path", () => {
    expect(readSetting(settings, "nope")).toBeNull();
    expect(readSetting(settings, "harness.deeper")).toBeNull();
    expect(readSetting(null, "harness")).toBeNull();
  });
});

describe("typed readers", () => {
  it("reads text", () => {
    expect(settingText(settings, "new_session.model")).toBe("opus");
    expect(settingText(settings, "harness")).toBe("codex");
    expect(settingText(settings, "new_session")).toBe("");
  });

  it("reads flags with their fallback", () => {
    expect(settingFlag(settings, "auto_compact", true)).toBe(false);
    expect(settingFlag(settings, "missing", true)).toBe(true);
  });

  it("reads numbers inside a range", () => {
    expect(settingCount(settings, "auto_compact_threshold", 90)).toBe(75);
    expect(settingCount(settings, "missing", 90)).toBe(90);
    expect(settingCount({ auto_compact_threshold: 4 }, "auto_compact_threshold", 90, { min: 50, max: 95 })).toBe(50);
    expect(settingCount({ auto_compact_threshold: 400 }, "auto_compact_threshold", 90, { min: 50, max: 95 })).toBe(95);
  });

  it("reads choices with their fallback", () => {
    expect(settingChoice(settings, "follow_up", ["queue", "steer"] as const, "queue")).toBe("steer");
    expect(settingChoice(settings, "harness", ["queue", "steer"] as const, "queue")).toBe("queue");
  });
});

describe("themeSetting", () => {
  it("reads the client's own key", () => {
    expect(themeSetting(settings)).toBe("light");
  });

  it("follows the system on a fresh install", () => {
    expect(themeSetting(null)).toBe("system");
    expect(themeSetting({ client: { theme: "sepia" } })).toBe("system");
  });

  it("writes the attribute the theme is drawn from", () => {
    applyTheme("dark");
    expect(document.documentElement.dataset.theme).toBe("dark");
  });
});

describe("enabledHarnesses", () => {
  it("reads the stored list", () => {
    expect(enabledHarnesses(settings, known)).toEqual(["claude", "codex"]);
  });

  it("means every harness when the list is missing", () => {
    expect(enabledHarnesses(null, known)).toEqual(known);
  });

  it("drops harnesses this client does not know", () => {
    expect(
      enabledHarnesses({ enabled_harnesses: ["codex", "future"] }, known),
    ).toEqual(["codex"]);
  });

  it("toggles one off and back on", () => {
    expect(toggleHarness(["claude", "codex"], "claude")).toEqual(["codex"]);
    expect(toggleHarness(["codex"], "claude")).toEqual(["codex", "claude"]);
  });
});

describe("labels", () => {
  it("names permissions and efforts", () => {
    expect(permissionLabel("full-access")).toBe("Full Access");
    expect(permissionLabel("read-only")).toBe("Read-only");
    expect(effortLabel("xhigh")).toBe("Extra High");
    expect(effortLabel("medium")).toBe("Medium");
  });

  it("groups a pairing code in two", () => {
    expect(formatPairCode("123456")).toBe("123 456");
    expect(formatPairCode(" 654321 ")).toBe("654 321");
    expect(formatPairCode("12")).toBe("12");
  });

  it("counts down to the code's expiry", () => {
    expect(remainingLabel(10_000, 5_000)).toBe("expires in 0:05");
    expect(remainingLabel(125_000, 5_000)).toBe("expires in 2:00");
    expect(remainingLabel(5_000, 5_000)).toBe("expired");
    expect(remainingLabel(1_000, 5_000)).toBe("expired");
  });

  it("dates a moment", () => {
    expect(momentLabel(Date.UTC(2024, 0, 2, 3, 4)).length).toBeGreaterThan(0);
  });
});

describe("model choices", () => {
  const info = (harness: Harness, name: string, models: { id: string; name: string }[]): HarnessInfo =>
    ({
      harness,
      name,
      enabled: true,
      problem: null,
      models,
      efforts: ["low", "medium"] as Effort[],
      permissions: ["auto"] as Permission[],
      capabilities: [],
    }) as HarnessInfo;

  it("encodes and decodes a harness's model", () => {
    expect(encodeModel("claude", "opus")).toBe("claude:opus");
    expect(decodeModel("claude:opus")).toEqual({ harness: "claude", id: "opus" });
    expect(decodeModel("default")).toBeNull();
    expect(decodeModel("future:opus")).toBeNull();
    expect(decodeModel("claude:")).toBeNull();
  });

  it("labels one harness's models plainly", () => {
    const choices = modelChoices(info("codex", "Codex", [{ id: "gpt", name: "GPT" }]));
    expect(choices).toEqual([{ value: "codex:gpt", label: "GPT" }]);
    expect(modelChoices(undefined)).toEqual([]);
  });

  it("labels every harness's models with the harness", () => {
    const choices = allModelChoices([
      info("claude", "Claude Code", [{ id: "opus", name: "Opus" }]),
      info("codex", "Codex", [{ id: "gpt", name: "GPT" }]),
    ]);
    expect(choices).toEqual([
      { value: "claude:opus", label: "Claude Code · Opus" },
      { value: "codex:gpt", label: "Codex · GPT" },
    ]);
  });

  it("reads a stored model, and `default` when none is stored", () => {
    expect(storedModel({ text_generation_model: { harness: "claude", id: "haiku" } }, "text_generation_model")).toBe(
      "claude:haiku",
    );
    expect(storedModel(null, "text_generation_model")).toBe(MODEL_DEFAULT);
    expect(storedModel({ text_generation_model: { harness: 3 } }, "text_generation_model")).toBe(MODEL_DEFAULT);
  });

  it("names a harness the host has not described", () => {
    expect(harnessLabel("opencode")).toBe("OpenCode");
    expect(harnessLabel("codex", info("codex", "Codex CLI", []))).toBe("Codex CLI");
  });
});

