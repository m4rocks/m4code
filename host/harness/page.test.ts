import { Effect } from "effect";
import { expect, test } from "vite-plus/test";

import type { Harness } from "@/protocol/Harness";

import { tempDir } from "../git/test-repo.ts";
import { testProgram } from "../platform/test-program.ts";
import {
  aggregatedModelsFor,
  decodeSettings,
  defaultSettings,
  enabledHarnessesList,
  pickedModels,
  setHarnessModels,
  type Settings,
  subagentAccess,
} from "../store/settings.ts";
import { HARNESSES } from "../store/wire.ts";
import { AUTH_UNKNOWN, SIGNED_OUT, signedInAs } from "./adapter.ts";
import { GROUPS } from "./capabilities.ts";
import { installCommand, selfUpdates } from "./maintenance.ts";
import { applyWrite, configOf, enableHarness, featuresOf, modelRows, storePicked } from "./page.ts";
import { adapterOf } from "./registry.ts";

const write = (settings: Settings, harness: Harness, path: string, value: unknown) =>
  Effect.runPromise(applyWrite(settings, adapterOf, harness, path, value));
const refused = async (settings: Settings, harness: Harness, path: string, value: unknown) => {
  const before = structuredClone(settings);
  const error = await Effect.runPromise(Effect.flip(applyWrite(settings, adapterOf, harness, path, value)));
  expect(settings).toEqual(before);
  return error.message;
};
const only = (...enabled: Harness[]): Settings => ({ ...defaultSettings(), enabled_harnesses: enabled });
const setup = { installed: false, executable: null, authenticated: null, account: null, installCommand: null, canSignOut: false };

test("every declared feature is listed, available or not", () => {
  for (const harness of HARNESSES) {
    const features = featuresOf(adapterOf(harness));
    expect(features.map((feature) => feature.label)).toEqual(Object.values(GROUPS));
    for (const feature of features) {
      expect(feature.available).toBe(feature.reason === null);
      expect(feature.status).toBe(feature.available ? "Supported" : "Unavailable");
    }
  }
});

test("the last enabled harness cannot be switched off", async () => {
  const settings = only("claude");
  expect(await refused(settings, "claude", "enabled_harnesses", [])).toContain("At least one harness");
  // Kept in the registered order, whatever order the page sends.
  await write(settings, "claude", "enabled_harnesses", ["antigravity", "codex", "codex"]);
  expect(enabledHarnessesList(settings)).toEqual(["codex", "antigravity"]);
  expect(await refused(settings, "claude", "enabled_harnesses", ["cursor"])).toMatch(/^enabled_harnesses: /);
});

test("vibe settings round trip through the harness page", async () => {
  const settings = defaultSettings();
  await write(settings, "vibe", "enabled_harnesses", ["vibe"]);
  await write(settings, "vibe", "custom_subagents.vibe_catalog", [{ id: "devstral", name: "Devstral" }]);
  await write(settings, "vibe", "custom_subagents.vibe_models", ["devstral"]);
  await write(settings, "vibe", "custom_subagents.vibe", false);
  await write(settings, "vibe", "custom_subagents.vibe_edits", false);
  const saved = decodeSettings(JSON.parse(JSON.stringify(settings)));
  expect(enabledHarnessesList(saved)).toEqual(["vibe"]);
  expect(pickedModels(saved, "vibe")).toEqual(["devstral"]);
  expect(aggregatedModelsFor(saved, ["vibe"])[0]?.id).toBe("devstral");
  expect(subagentAccess(saved, "vibe")).toEqual({ on: false, edits: false, cross_harness: false });
  await refused(defaultSettings(), "codex", "custom_subagents.vibe", true);
});

test("a page only writes its own harness's settings", async () => {
  const settings = defaultSettings();
  for (const path of ["claude_path", "chrome_default", "limits", "claude_models", "claude_picked", "claude_subagents"]) {
    expect(await refused(settings, "codex", path, null)).toBe("Codex has no Claude Code settings.");
  }
  expect(await refused(settings, "claude", "custom_subagents.codex_cross_harness", true)).toBe(
    "Codex's subagent settings belong to its own page, not this one.",
  );
  expect(await refused(settings, "codex", "custom_subagents", {})).toBe(
    "Codex's subagent settings belong to its own page, not this one.",
  );
  expect(await refused(settings, "claude", "shell", "/bin/fish")).toBe("shell is not a setting this page writes.");
  expect(await refused(settings, "codex", "custom_subagents.cursor", true)).toBe("cursor is not one of m4code's subagents.");
  expect(await refused(settings, "codex", "custom_subagents.codex_model", [])).toBe(
    "subagents_model is not a setting this page writes.",
  );
  expect(await refused(settings, "codex", "custom_subagents.codex_edits", "yes")).toMatch(/^subagents_edits: invalid type/);
  expect(await refused(settings, "claude", "chrome_default", 1)).toMatch(/^chrome_default: invalid type/);
});

test("each page picks its own usage model group, or all groups", async () => {
  const settings = defaultSettings();
  await write(settings, "antigravity", "usage_group", "gemini-models");
  await write(settings, "claude", "usage_group", "claude");
  expect(settings.usage_groups).toEqual({ antigravity: "gemini-models", claude: "claude" });
  await write(settings, "antigravity", "usage_group", null);
  expect(settings.usage_groups).toEqual({ claude: "claude" });
  expect(await refused(settings, "antigravity", "usage_group", 1)).toMatch(/^usage_group: invalid type/);
});

test("claude's delegation switches are always written together", async () => {
  const settings = defaultSettings();
  await write(settings, "claude", "claude_subagents", { on: true, cross_harness: false, edits: false });
  expect(settings.claude_subagents).toEqual({ on: false, edits: false, cross_harness: false });
  await write(settings, "claude", "claude_subagents.cross_harness", true);
  expect(settings.claude_subagents).toEqual({ on: true, edits: false, cross_harness: true });
  await write(settings, "claude", "claude_subagents.edits", true);
  await write(settings, "claude", "claude_subagents.on", false);
  expect(settings.claude_subagents).toEqual({ on: false, edits: true, cross_harness: false });
});

test("the claude path is an existing file or a program on PATH", async () => {
  const folder = tempDir();
  const exe = testProgram(folder, "claude-here", "");
  const settings = defaultSettings();
  await write(settings, "claude", "claude_path", `  ${exe} `);
  expect(settings.claude_path).toBe(exe);
  expect(await refused(settings, "claude", "claude_path", "/definitely/not/here")).toBe(
    "Claude path: “/definitely/not/here” is not a file or a program on PATH.",
  );
  expect(await refused(settings, "claude", "claude_path", folder)).toContain("is not a file or a program");
  await write(settings, "claude", "claude_path", "node");
  expect(settings.claude_path).not.toBe("node");
  for (const unset of ["  ", null]) {
    settings.claude_path = exe;
    await write(settings, "claude", "claude_path", unset);
    expect(settings.claude_path).toBe(null);
  }
});

test("hidden skills are parsed by the page's own rule", async () => {
  const settings = defaultSettings();
  await write(settings, "claude", "limits", "dataviz, claude-api");
  expect(configOf(settings, adapterOf("claude"), null, null, setup).claude?.hiddenSkills).toBe("dataviz, claude-api");
  expect(await refused(settings, "claude", "limits", "not a skill!")).toContain("is not a skill name");
  expect(await refused(settings, "claude", "limits", ["dataviz"])).toBe("limits: the hidden-skills field takes text.");
});

test("a harness that was not reported or has a problem offers no models", () => {
  for (const harness of HARNESSES) {
    const adapter = adapterOf(harness);
    const empty = defaultSettings();
    expect(configOf(empty, adapter, null, null, setup)).toMatchObject({ models: [], picked: null });
    expect(modelRows(empty, harness, null)).toEqual([]);

    const cached = defaultSettings();
    setHarnessModels(cached, harness, [{ id: "m1", name: "Model 1", efforts: null }]);
    storePicked(cached, harness, ["m1"]);
    expect(configOf(cached, adapter, null, null, setup)).toMatchObject({
      models: [{ id: "m1", name: "Model 1" }],
      picked: ["m1"],
    });
    expect(modelRows(cached, harness, null)).toHaveLength(1);
    expect(configOf(cached, adapter, "Sign in first.", null, setup)).toMatchObject({ models: [], problem: "Sign in first." });
    expect(modelRows(cached, harness, "Sign in first.")).toEqual([]);
  }
});

test("a lookup failure keeps the stored models and the reason, without calling the agent unusable", () => {
  for (const harness of HARNESSES) {
    const adapter = adapterOf(harness);
    const settings = defaultSettings();
    setHarnessModels(settings, harness, [{ id: "m1", name: "Model 1", efforts: null }]);
    storePicked(settings, harness, ["m1"]);
    expect(configOf(settings, adapter, null, null, setup, { checking: true, modelsError: null })).toMatchObject({
      models: [{ id: "m1", name: "Model 1" }],
      checking: true,
      modelsError: null,
      problem: null,
    });
    expect(configOf(settings, adapter, null, null, setup, { checking: false, modelsError: "timed out" })).toMatchObject({
      models: [{ id: "m1", name: "Model 1" }],
      checking: false,
      modelsError: "timed out",
      problem: null,
    });
    expect(modelRows(settings, harness, null)).toHaveLength(1);
  }
});

test("a ticked model the agent stopped offering stays in the picker so it can be unticked", () => {
  const settings = defaultSettings();
  setHarnessModels(settings, "codex", [
    { id: "a", name: "A", efforts: null },
    { id: "b", name: "B", efforts: null },
  ]);
  expect(modelRows(settings, "codex", null).map((row) => row.picked)).toEqual([true, true]);
  storePicked(settings, "codex", ["gone", "b"]);
  expect(modelRows(settings, "codex", null)).toEqual([
    { id: "a", name: "A", picked: false, offered: true },
    { id: "b", name: "B", picked: true, offered: true },
    { id: "gone", name: "gone", picked: true, offered: false },
  ]);
});

test("enabling an installed harness preserves the registered order", () => {
  const settings = only("codex");
  expect(enableHarness(settings, "codex")).toBe(false);
  expect(enableHarness(settings, "claude")).toBe(true);
  expect(enabledHarnessesList(settings)).toEqual(["claude", "codex"]);
});

test("every harness declares an install command, and only antigravity updates itself", () => {
  for (const harness of HARNESSES) {
    expect(installCommand(adapterOf(harness))).not.toBe("");
    expect(selfUpdates(adapterOf(harness))).toBe(harness === "antigravity");
  }
});

test("reads each harness's sign-in status", () => {
  const read = (harness: Harness, ok: boolean, stdout: string, stderr = "") => {
    const status = adapterOf(harness).signIn.status;
    return status !== null && "read" in status ? status.read(ok, stdout, stderr) : undefined;
  };
  expect(read("claude", true, '{"loggedIn":true,"email":"dev@example.com","authMethod":"claudeai"}')).toEqual(
    signedInAs("dev@example.com"),
  );
  expect(read("claude", true, '{"loggedIn":true,"subscriptionType":" max "}')).toEqual(signedInAs("max"));
  expect(read("claude", true, '{"loggedIn":true,"authMethod":"None"}')).toEqual(signedInAs(null));
  expect(read("claude", false, '{"loggedIn":false,"authMethod":"none"}')).toEqual(SIGNED_OUT);
  expect(read("claude", true, "not json")).toEqual(AUTH_UNKNOWN);
  expect(read("claude", true, '{"loggedIn":"yes"}')).toEqual(AUTH_UNKNOWN);

  expect(read("codex", true, "Logged in using ChatGPT\n")).toEqual(signedInAs("ChatGPT"));
  expect(read("codex", true, "Warning: config", "Logged in as dev@example.com")).toEqual(signedInAs("dev@example.com"));
  expect(read("codex", false, "", "Not logged in")).toEqual(SIGNED_OUT);
  expect(read("codex", false, "Logged in using ChatGPT")).toEqual(AUTH_UNKNOWN);
  expect(read("codex", false, "", "Permission denied")).toEqual(AUTH_UNKNOWN);

  expect(read("antigravity", true, "Signed in as dev@example.com (Google OAuth).\n")).toEqual(signedInAs("dev@example.com"));
  expect(read("antigravity", true, "Signed in as dev@example.com.\n")).toEqual(signedInAs("dev@example.com"));
  expect(read("antigravity", true, "Not signed in")).toEqual(SIGNED_OUT);
  expect(read("antigravity", false, "Not signed in")).toEqual(SIGNED_OUT);
  expect(read("antigravity", false, "Signed in as dev@example.com")).toEqual(AUTH_UNKNOWN);

  const header = "┌  Credentials ~/.local/share/opencode/auth.json\n";
  expect(read("opencode", true, `${header}●  Anthropic\n└  1 credential\n`)).toEqual(signedInAs("Anthropic"));
  expect(read("opencode", true, `${header}└  0 credentials\n`)).toEqual(SIGNED_OUT);
  expect(read("opencode", true, header)).toEqual(SIGNED_OUT);
  expect(read("opencode", false, `${header}●  Anthropic`)).toEqual(AUTH_UNKNOWN);
  // Vibe has no status command: its sign-in is asked of vibe-acp over ACP.
  const vibe = adapterOf("vibe").signIn.status;
  expect(vibe !== null && "ask" in vibe).toBe(true);
});
