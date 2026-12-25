import { describe, expect, it } from "vite-plus/test";

import type { Command } from "@/protocol/Command";

import {
  aggregatedModelsFor,
  decodeSettings,
  defaultSettings,
  enabledHarnessesList,
  executablePath,
  pickedModels,
  readStoredSettings,
  setHarnessCommands,
  setHarnessModels,
  setHarnessModes,
  settingError,
  storedSettingsValue,
  subagentAccess,
} from "./settings.ts";
import { HARNESSES } from "./wire.ts";

describe("settings", () => {
  it("keep a harness's last commands until it reports others", () => {
    const review = (): Command[] => [{ name: "review", description: "Review a PR" }];
    const settings = defaultSettings();
    expect(setHarnessCommands(settings, "claude", review())).toBe(true);
    expect(setHarnessCommands(settings, "claude", review())).toBe(false);
    expect(setHarnessCommands(settings, "claude", [])).toBe(false);
    expect(settings.harness_commands).toEqual({ claude: review() });
    expect(setHarnessModes(settings, "codex", [["a", "A"]])).toBe(true);
    expect(setHarnessModes(settings, "claude", [["b", "B"]])).toBe(true);
    expect(Object.keys(settings.harness_modes)).toEqual(["claude", "codex"]);
  });

  it("merge Claude's delegation switches in both directions", () => {
    for (const on of [false, true]) {
      for (const cross of [false, true]) {
        const settings = decodeSettings({ claude_subagents: { on, cross_harness: cross, edits: false } });
        expect(settings.claude_subagents).toEqual({ on: on && cross, edits: false, cross_harness: on && cross });
        expect(subagentAccess(settings, "claude")).toEqual(settings.claude_subagents);
      }
    }
  });

  it("enable edits and cross-harness work when nothing is saved for an agent", () => {
    const settings = decodeSettings({ custom_subagents: {} });
    for (const agent of HARNESSES) expect(subagentAccess(settings, agent)).toEqual({ on: true, edits: true, cross_harness: true });
    expect(settings.custom_subagents).toEqual(defaultSettings().custom_subagents);
    expect(Object.keys(settings.custom_subagents).slice(0, 6)).toEqual([
      "codex",
      "codex_models",
      "codex_edits",
      "codex_catalog",
      "codex_cross_harness",
      "opencode",
    ]);
    const explicit = decodeSettings({ custom_subagents: { codex: false, codex_edits: false, opencode: true, opencode_edits: false } });
    expect(subagentAccess(explicit, "codex")).toMatchObject({ on: false, edits: false });
    expect(subagentAccess(explicit, "opencode")).toMatchObject({ on: true, edits: false });
    for (const on of [false, true]) {
      for (const cross of [false, true]) {
        const merged = decodeSettings({ custom_subagents: { codex: on, codex_cross_harness: cross } });
        expect(subagentAccess(merged, "codex")).toMatchObject({ on: on && cross, cross_harness: on && cross });
        expect(decodeSettings(JSON.parse(JSON.stringify(merged)))).toEqual(merged);
      }
    }
  });

  it("default auto compaction on at 400k and ignore legacy percentages", () => {
    const legacy = decodeSettings({ auto_compact_threshold: 75, cache_minutes: { codex: 10 } });
    expect([legacy.auto_compact, legacy.auto_compact_k]).toEqual([true, 400]);
    expect(Object.hasOwn(legacy, "cache_minutes")).toBe(false);
    const custom = decodeSettings({ auto_compact: false, auto_compact_k: 75 });
    expect([custom.auto_compact, custom.auto_compact_k]).toEqual([false, 75]);
  });

  it("steer messages sent mid-turn unless the user chose to queue", () => {
    const older = defaultSettings();
    expect([older.follow_up, older.idle_compact, older.remove_merged_worktrees]).toEqual(["steer", true, true]);
    expect(decodeSettings({ follow_up: "queue" }).follow_up).toBe("queue");
  });

  it("serialise every key, in the order Rust declared them", () => {
    expect(JSON.stringify(defaultSettings())).toBe(
      '{"claude_path":null,"shell":null,"update_url":null,"editor":null,"scale":null,"chrome_default":false,"harness":"claude",' +
        '"limit_policy":{"kind":"pause"},"enabled_harnesses":null,"new_session":{"model":null,"effort":null,"permission_mode":null},' +
        '"text_generation_model":null,"architecture_model":null,"advisor_model":null,"scout_model":null,"m4code_tools_off":[],' +
        '"trimmed_tools":[],"applied_trims":[],"limits":{"skills_off":[]},"custom_subagents":{' +
        ["codex", "opencode", "antigravity", "vibe"]
          .map((a) => `"${a}":true,"${a}_models":[],"${a}_edits":true,"${a}_catalog":[],"${a}_cross_harness":true`)
          .join(",") +
        '},"claude_subagents":{"on":true,"edits":true,"cross_harness":true},"claude_models":[],"claude_picked":[],"harness_modes":{},' +
        '"harness_commands":{},"skills":{"installed":[],"global_enabled":[],"project_enabled":{}},"follow_up":"steer",' +
        '"auto_compact":true,"idle_compact":true,"auto_compact_k":400,"usage_display":"used","usage_groups":{},"notify_model_on_limit":true,' +
        '"disable_agent_attribution":false,"notify_finished":true,"notify_needs_you":true,"notify_failed":true,"notify_limited":true,' +
        '"remove_merged_worktrees":true,"auto_close_github":true,"wake_lock":true,"close_to_tray":true,"tailscale_serve":true,' +
        '"auto_update":true,"start_on_login":false,"auto_resume_on_startup":false}',
    );
  });

  it("do not reset the others over two names of one setting", () => {
    const saved = { ...defaultSettings(), auto_compact_k: 123, claudiu_tools_off: [], m4code_tools_off: ["sessions"] };
    const stored = readStoredSettings(saved);
    expect([stored.settings.auto_compact_k, stored.settings.m4code_tools_off]).toEqual([123, ["sessions"]]);
    expect(stored.unreadable).toEqual({ claudiu_tools_off: [] });
    const first = readStoredSettings({ claudiu_tools_off: ["lsp"], m4code_tools_off: ["sessions"] });
    expect(first.settings.m4code_tools_off).toEqual(["sessions"]);
    expect(decodeSettings({ claudiu_tools_off: ["lsp"] }).m4code_tools_off).toEqual(["lsp"]);
    // The old name alone, beside a key that does not read, still counts.
    expect(readStoredSettings({ claudiu_tools_off: ["lsp"], scale: "x" }).settings.m4code_tools_off).toEqual(["lsp"]);
  });

  it("keep every other setting and the saved value of one unreadable key", () => {
    const stored = readStoredSettings({ follow_up: "steer", auto_compact_k: 50, limit_policy: { kind: "from-the-future" } });
    expect([stored.settings.follow_up, stored.settings.auto_compact_k]).toEqual(["steer", 50]);
    expect(Object.keys(stored.unreadable)).toEqual(["limit_policy"]);
    expect(storedSettingsValue(stored)["limit_policy"]).toEqual({ kind: "from-the-future" });
    expect(storedSettingsValue(stored)["follow_up"]).toBe("steer");
    expect(stored.settings.limit_policy).toEqual({ kind: "pause" });
  });

  it("drop keys they do not know, and read anything but an object as nothing", () => {
    expect(Object.hasOwn(storedSettingsValue(readStoredSettings({ from_the_future: 1 })), "from_the_future")).toBe(false);
    expect(Object.hasOwn(storedSettingsValue(readStoredSettings({ from_the_future: 1, scale: -1 })), "from_the_future")).toBe(false);
    for (const value of [null, 1, "x", []]) expect(readStoredSettings(value).settings).toEqual(defaultSettings());
  });

  it("say why a value does not read, in serde's words", () => {
    const why = (key: string, value: unknown) => settingError(key, value);
    expect(why("scale", 110)).toBeNull();
    expect(why("scale", "big")).toBe('invalid type: string "big", expected u32');
    expect(why("scale", -1)).toBe("invalid value: integer `-1`, expected u32");
    expect(why("auto_compact_k", 1.5)).toBe("invalid type: floating point `1.5`, expected u64");
    expect(why("wake_lock", null)).toBe("invalid type: null, expected a boolean");
    expect(why("follow_up", "later")).toBe("unknown variant `later`, expected `queue` or `steer`");
    expect(why("harness", "x")).toBe("unknown variant `x`, expected one of `claude`, `codex`, `opencode`, `antigravity`, `vibe`");
    expect(why("new_session", { permission_mode: "yolo" })).toBe(
      "unknown variant `yolo`, expected one of `ask`, `dontAsk`, `manual`, `plan`, `read-only`, `acceptEdits`, `auto`, `bypassPermissions`, `full-access`",
    );
    expect(why("applied_trims", {})).toBe("invalid type: map, expected a sequence");
    expect(why("advisor_model", { id: "x" })).toBe("missing field `harness`");
    expect(why("usage_groups", { antigravity: "gemini-models" })).toBeNull();
    expect(why("usage_groups", { antigravity: 1 })).toBe('invalid type: integer `1`, expected a string');
    expect(why("scout_model", "off")).toBe("data did not match any variant of untagged enum ScoutModel");
    expect(why("unknown", 1)).toBeNull();
  });

  it("read the older shapes of nested settings", () => {
    const load = (new_session: object) => decodeSettings({ new_session }).new_session.permission_mode;
    expect(load({ permission_mode: "manual", mode_id: "default" })).toBe("read-only");
    expect(load({ mode_id: "agent-full-access" })).toBe("full-access");
    expect(load({ mode_id: "accept-edits" })).toBe("auto");
    expect(load({ mode_id: "default" })).toBe("read-only");
    expect(load({ mode_id: "build" })).toBe("auto");
    expect(load({ mode_id: "custom" })).toBeNull();
    expect(decodeSettings({ m4code_tools_off: ["visual", "github", 3] }).m4code_tools_off).toEqual(["github"]);
    expect(decodeSettings({ scout_model: "none" }).scout_model).toBe("none");
    expect(decodeSettings({ claude_models: [{ id: "a", name: "A" }] }).claude_models).toEqual([{ efforts: null, id: "a", name: "A" }]);
    expect(decodeSettings({ skills: { installed: [{ name: "n", source: "o/r", skill_id: "n" }] } }).skills.installed[0]).toEqual({
      name: "n",
      source: "o/r",
      skill_id: "n",
      description: "",
      installed_at: 0,
    });
  });

  it("offer no models for a harness that has reported none, and only the ticked ones", () => {
    const settings = defaultSettings();
    expect(aggregatedModelsFor(settings, HARNESSES)).toEqual([]);
    const models = [
      { efforts: null, id: "a", name: "A" },
      { efforts: [], id: "b", name: "B" },
    ];
    expect(setHarnessModels(settings, "claude", models)).toBe(true);
    expect(setHarnessModels(settings, "claude", [...models])).toBe(false);
    expect(setHarnessModels(settings, "codex", [models[0]!])).toBe(true);
    settings.claude_picked = ["b"];
    settings.custom_subagents.codex_models = ["gone"];
    expect(aggregatedModelsFor(settings, ["claude", "codex"]).map((m) => `${m.harness}:${m.id}`)).toEqual(["claude:b", "codex:a"]);
    expect(pickedModels(settings, "codex")).toEqual(["gone"]);
  });

  it("enable every harness until the user chooses some, and give only Claude Code a path", () => {
    const settings = decodeSettings({ claude_path: "/c", enabled_harnesses: [] });
    expect(enabledHarnessesList(settings)).toEqual(HARNESSES);
    settings.enabled_harnesses = ["vibe", "claude"];
    expect(enabledHarnessesList(settings)).toEqual(["claude", "vibe"]);
    expect([executablePath(settings, "claude"), executablePath(settings, "codex")]).toEqual(["/c", null]);
  });
});
