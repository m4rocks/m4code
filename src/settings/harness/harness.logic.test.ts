import { describe, expect, it } from "vite-plus/test";

import type { HarnessConfig } from "@/protocol/HarnessConfig";
import type { HarnessModelRow } from "@/protocol/HarnessModelRow";

import {
  DELEGATION_DETAIL,
  catalogIds,
  delegationPath,
  delegationView,
  isTicked,
  modelMatches,
  modelsDetail,
  modelsValue,
  onCount,
  pickedNames,
  pickerRows,
  statusLine,
  tick,
  toggledHarnesses,
} from "./harness.logic";

function config(overrides: Partial<HarnessConfig> = {}): HarnessConfig {
  return {
    harness: "claude",
    enabled: true,
    problem: null,
    models: [],
    picked: null,
    delegation: { on: false, crossHarness: false, refusal: null },
    claude: null,
    features: [],
    warning: null,
    ...overrides,
  };
}

function row(id: string, name: string, picked: boolean, offered = true): HarnessModelRow {
  return { id, name, picked, offered };
}

describe("the models picker's tick rule", () => {
  const catalog = ["a", "b", "c"];

  it("starts from every model when one is unticked", () => {
    expect(tick([], catalog, "b")).toEqual(["a", "c"]);
  });

  it("keeps the last ticked model ticked, so the picker always has one", () => {
    expect(tick(["c"], catalog, "c")).toEqual(["c"]);
    expect(tick([], ["a"], "a")).toEqual(["a"]);
  });

  it("cannot untick its way to an empty list", () => {
    let picked: string[] = [];
    for (const id of ["a", "b", "a", "b", "c", "c"]) picked = tick(picked, catalog, id);
    expect(picked.length).toBeGreaterThan(0);
  });

  it("adds back a model that was unticked", () => {
    expect(tick(["c"], catalog, "a")).toEqual(["c", "a"]);
  });

  it("never fills the first tick from models the adapter dropped", () => {
    const rows = [row("a", "A", true), row("b", "B", true), row("gone", "gone", true, false)];
    expect(tick([], catalogIds(rows), "a")).toEqual(["b"]);
  });

  it("treats no list at all as every model ticked", () => {
    expect(isTicked([], "anything")).toBe(true);
    expect(isTicked(["a"], "a")).toBe(true);
    expect(isTicked(["a"], "b")).toBe(false);
  });
});

describe("the models picker's rows", () => {
  it("keeps the dropped model last and marks it", () => {
    const rows = [row("a", "A", true), row("gone", "gone", true, false)];
    expect(pickerRows(rows, "").map((model) => [model.id, model.offered])).toEqual([
      ["a", true],
      ["gone", false],
    ]);
    expect(rows[1]?.offered).toBe(false);
  });

  it("matches every word of the search against the name or the id", () => {
    const sol = { id: "openai/gpt-6.1-sol", name: "openai/GPT-6.1 Sol" };
    expect(modelMatches("", sol)).toBe(true);
    expect(modelMatches("  GPT sol ", sol)).toBe(true);
    expect(modelMatches("openai 6.1", sol)).toBe(true);
    expect(modelMatches("gpt luna", sol)).toBe(false);
    expect(modelMatches("anthropic", sol)).toBe(false);
  });

  it("answers a search with nothing in it with one note", () => {
    expect(pickerRows([row("a", "A", true)], "luna")).toEqual([]);
    expect(pickerRows([row("a", "A", true), row("b", "B", true)], "b").map((model) => model.id)).toEqual(["b"]);
  });
});

describe("the models row", () => {
  const models = [
    { id: "a", name: "A" },
    { id: "b", name: "B" },
  ];

  it("counts only the models the adapter still offers", () => {
    expect(onCount(models, ["a", "gone-1", "gone-2"])).toBe("1 of 2 on");
    expect(onCount(models, null)).toBe("2 of 2 on");
    expect(onCount(models, [])).toBe("2 of 2 on");
  });

  it("says how many of the offered models are on, or why there are none", () => {
    expect(modelsValue(config({ models, picked: ["a"] }))).toBe("1 of 2 on");
    expect(modelsValue(config())).toBe("None loaded");
    expect(modelsValue(config({ problem: "codex is not installed" }))).toBe("Couldn't load");
  });

  it("says whether the ticks also reach subagents", () => {
    expect(modelsDetail(config())).toBe("Shown in the model picker");
    expect(modelsDetail(config({ delegation: { on: true, crossHarness: true, refusal: null } }))).toBe(
      "Shown in the model picker and offered to subagents",
    );
  });
});

describe("the harness list's status line", () => {
  const models = [
    { id: "a", name: "A" },
    { id: "b", name: "B" },
  ];

  it("reads Disabled when the harness is off", () => {
    expect(statusLine(config({ enabled: false }))).toEqual({ text: "Disabled", tone: "subtle" });
  });

  it("counts the models and the delegation switch", () => {
    const live = config({
      models,
      picked: null,
      delegation: { on: true, crossHarness: true, refusal: null },
    });
    expect(statusLine(live)).toEqual({ text: "Enabled · 2 models · cross-harness subagents on", tone: "muted" });
    expect(statusLine(config({ models: [models[0]!], delegation: live.delegation })).text).toBe(
      "Enabled · 1 model · cross-harness subagents on",
    );
    expect(statusLine(config({ models })).text).toBe("Enabled · 2 models · cross-harness subagents off");
  });

  it("says why the models could not be loaded, in the warning tone", () => {
    expect(statusLine(config({ problem: "codex is not installed" }))).toEqual({
      text: "Enabled · couldn't load models (codex is not installed)",
      tone: "warning",
    });
    // The adapter's shipped models still count for the picker, but the row says they were not read from it.
    expect(statusLine(config({ models, problem: "codex is not installed" })).tone).toBe("warning");
  });

  it("keeps counting a dropped model the user had ticked", () => {
    const dropped = config({ models, picked: ["a", "gone"] });
    expect(statusLine(dropped).text).toBe("Enabled · 2 models · cross-harness subagents off");
  });
});

describe("the delegation switch", () => {
  it("writes the path its own harness holds", () => {
    expect(delegationPath("claude")).toBe("claude_subagents.cross_harness");
    expect(delegationPath("codex")).toBe("custom_subagents.codex_cross_harness");
    expect(delegationPath("opencode")).toBe("custom_subagents.opencode_cross_harness");
    expect(delegationPath("antigravity")).toBe("custom_subagents.antigravity_cross_harness");
  });

  it("is on only when the adapter allows delegation", () => {
    const allowed = delegationView(config({ delegation: { on: true, crossHarness: true, refusal: null } }));
    expect(allowed).toEqual({ on: true, disabled: false, detail: DELEGATION_DETAIL });
    const off = delegationView(config({ delegation: { on: false, crossHarness: false, refusal: null } }));
    expect(off.on).toBe(false);
    expect(off.disabled).toBe(false);
  });

  it("is disabled with the adapter's refusal as its description", () => {
    const view = delegationView(
      config({
        delegation: { on: true, crossHarness: true, refusal: "This adapter cannot run as a subagent." },
      }),
    );
    expect(view).toEqual({
      on: false,
      disabled: true,
      detail: "This adapter cannot run as a subagent.",
    });
  });
});

describe("the ticked model names", () => {
  it("names what the adapter still offers and falls back to the id", () => {
    const names = pickedNames(
      config({
        models: [
          { id: "a", name: "Opus" },
          { id: "b", name: "Haiku" },
        ],
        picked: ["a", "gone"],
      }),
    );
    expect(names).toEqual(["Opus", "gone"]);
  });

  it("shows nothing while every model is on", () => {
    expect(pickedNames(config())).toEqual([]);
  });
});

describe("switching a harness on or off", () => {
  it("adds or removes one and keeps the others", () => {
    expect(toggledHarnesses(["claude", "codex"], "opencode")).toEqual(["claude", "codex", "opencode"]);
    expect(toggledHarnesses(["claude", "codex"], "claude")).toEqual(["codex"]);
  });
});
