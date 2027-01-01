import { writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { stdioServer } from "../mcp/session.ts";
import { decodeSettings, defaultSettings, subagentAccess } from "../store/settings.ts";
import { HARNESSES } from "../store/wire.ts";
import { EMPTY_PLAN } from "./adapter.ts";
import { GROUPS, type Group, refusal, subagentRefusal } from "./capabilities.ts";
import { claude } from "./claude/adapter.ts";
import { opencode } from "./opencode/adapter.ts";
import { isHostApproved, offeredPermissions, PERMISSIONS, permissionOf } from "./permission.ts";
import { ADAPTERS, adapterOf, overrideServer, parseOverride } from "./registry.ts";
import { scratch, throwawayHome } from "./test-kit.ts";

const folder = scratch("registry");
throwawayHome(() => folder("home"));

describe("the adapters", () => {
  it("are one per harness, in the order harnesses are listed", () => {
    expect(ADAPTERS.map((a) => a.harness)).toEqual([...HARNESSES]);
    for (const harness of HARNESSES) expect(adapterOf(harness).harness).toBe(harness);
    expect(ADAPTERS.map((a) => a.name)).toEqual(["Claude Code", "Codex", "OpenCode", "Antigravity", "Mistral Vibe"]);
    expect(ADAPTERS.map((a) => a.provider === null)).toEqual([true, false, false, false, false]);
  });

  it("each state where every capability comes from", () => {
    for (const adapter of ADAPTERS) {
      for (const group of Object.keys(GROUPS) as Group[]) {
        const fact = adapter.capabilities[group];
        expect(fact.terms.url.startsWith("https://") && fact.terms.sentence.trim() !== "").toBe(true);
        expect((refusal(fact) ?? ("test" in fact.support ? fact.support.test : "")).trim()).not.toBe("");
      }
    }
  });

  it("need the cross-harness toggle on both sides for a subagent", () => {
    const [claude, codex] = [adapterOf("claude"), adapterOf("codex")];
    const settings = defaultSettings();
    expect(subagentRefusal(settings, claude, codex)).toBeNull();
    settings.custom_subagents.codex_cross_harness = false;
    expect(subagentRefusal(settings, claude, codex)).not.toBeNull();
    expect(subagentRefusal(settings, codex, claude)).not.toBeNull();
    expect(subagentRefusal(settings, codex, codex)).toBeNull();
    expect(subagentRefusal(settings, null, codex)).toBeNull();
  });

  it("keep permission mappings and fallbacks consistent", () => {
    for (const adapter of ADAPTERS) {
      for (const permission of PERMISSIONS) {
        const mode = adapter.modes[permission];
        expect(Object.values(mode)[0]?.trim()).not.toBe("");
      }
      expect(isHostApproved(adapter, "read-only") || isHostApproved(adapter, "auto")).toBe(false);
    }
    const without = ["default", "acceptEdits", "plan", "dontAsk", "bypassPermissions"].map((id) => [id, id] as const);
    expect(offeredPermissions(adapterOf("claude"), without)).toEqual(["read-only", "full-access"]);
    expect(permissionOf(adapterOf("opencode"), "build")).toBe("auto");
    expect(permissionOf(adapterOf("antigravity"), "default")).toBe("full-access");
    expect(permissionOf(adapterOf("claude"), "custom")).toBeNull();
  });

  // The settings decoder keeps its own table of the mode ids older builds saved; it must agree with the adapters.
  it("name their modes as an old saved default is read", () => {
    const special = new Set(["default", "workspace-write", "ask", "manual", "dontAsk", "accept-edits", "fullAccess"]);
    const ids = ADAPTERS.flatMap((adapter) => [
      ...Object.keys(adapter.modes.aliases),
      ...PERMISSIONS.flatMap((p) => Object.values(adapter.modes[p]).filter((value) => !value.includes(" "))),
    ]).filter((id) => !special.has(id));
    for (const id of ids) {
      const first = ADAPTERS.map((adapter) => permissionOf(adapter, id)).find((found) => found !== null);
      expect([id, decodeSettings({ new_session: { mode_id: id } }).new_session.permission_mode]).toEqual([id, first]);
    }
  });

  it("say how the session core is to treat each agent, without it asking which it is", () => {
    const table = Object.fromEntries(
      ADAPTERS.map((a) => [a.harness, [a.protocol.worksUnprompted, a.protocol.renameMethod, a.protocol.startedConversation !== null]]),
    );
    expect(table).toEqual({
      claude: [true, "_claude/rename_session", false],
      codex: [false, "_session/rename", false],
      opencode: [false, null, false],
      antigravity: [true, null, true],
      vibe: [false, null, false],
    });
    // Whoever resumes after a background command works unprompted.
    for (const adapter of ADAPTERS) {
      if (adapter.provider?.resumesAfterBackground === true) expect(adapter.protocol.worksUnprompted).toBe(true);
    }
    const bare = { sessionUpdate: "usage_update" };
    const costed = { ...bare, cost: { amount: 1 } };
    for (const adapter of ADAPTERS) {
      expect(adapter.protocol.closesStep(costed)).toBe(true);
      expect(adapter.protocol.closesStep(bare)).toBe(adapter.harness !== "claude");
      expect(adapter.protocol.closesStep({ sessionUpdate: "plan" })).toBe(false);
    }
    expect(adapterOf("claude").protocol.closesStep({ ...bare, cost: null })).toBe(false);
  });

  it("name each harness in lowercase in the store, and each adapter by its own harness", () => {
    expect(HARNESSES.filter((key) => key !== key.toLowerCase())).toEqual([]);
    expect(ADAPTERS.map((adapter) => adapter.harness).sort()).toEqual([...HARNESSES].sort());
  });

  it("give absent subagent permissions as on and keep explicit choices", () => {
    expect(subagentAccess(decodeSettings({ claude_subagents: {} }), "claude")).toMatchObject({ on: true, edits: true });
    expect(subagentAccess(decodeSettings({ claude_subagents: { on: false, edits: false } }), "claude")).toMatchObject({
      on: false,
      edits: false,
    });
  });
});

describe("the agent a test host runs instead", () => {
  it("keeps a path with spaces and still takes arguments", () => {
    const agent = join(folder(), "fake agent");
    writeFileSync(agent, "");
    expect(parseOverride(agent)).toEqual({ program: agent, args: [] });
    expect(parseOverride("agent --slow")).toEqual({ program: "agent", args: ["--slow"] });
    expect(parseOverride(" ")).toBeNull();
    expect(overrideServer()).toBeNull();
    process.env["M4CODE_ACP_SERVER"] = "agent -v";
    expect(overrideServer()).toEqual({ program: "agent", args: ["-v"] });
  });

  it("is given an MCP server's environment by name", () => {
    expect(stdioServer("m4code", { command: "/bin/m4code", args: ["--mcp-title"], env: [["M4CODE_RECORD", "r1"]], revision: "1" })).toEqual({
      name: "m4code",
      command: "/bin/m4code",
      args: ["--mcp-title"],
      env: [{ name: "M4CODE_RECORD", value: "r1" }],
    });
  });
});

// Windows' write block takes exact files and folders, and Git Bash can't start inside it.
describe.runIf(process.platform === "win32")("inside Windows' write block", () => {
  it("names every folder an agent writes, and only uses prefixes for single-file configs", () => {
    for (const adapter of ADAPTERS) {
      for (const path of adapter.files(homedir()).state) {
        if (typeof path === "string") continue;
        expect([adapter.harness, path.prefix.endsWith(".claude.json")]).toEqual(["claude", true]);
      }
    }
  });

  it("gives Claude its PowerShell tool and no Bash tool, and keeps what else the session asked for", () => {
    const meta = { claudeCode: { options: { allowedTools: ["a"], settings: { attribution: {}, permissions: { deny: ["WebSearch"] } } } } };
    const plan = claude.inBlock!({ ...EMPTY_PLAN, env: [["A", "1"]], meta });
    expect(plan.env).toEqual([["A", "1"], ["CLAUDE_CODE_USE_POWERSHELL_TOOL", "1"]]);
    expect(plan.meta).toEqual({ claudeCode: { options: { allowedTools: ["a"], settings: { attribution: {}, permissions: { deny: ["WebSearch", "Bash"] } } } } });
  });

  it("pins OpenCode to PowerShell on top of the config it already starts with", () => {
    const plan = opencode.inBlock!({ ...EMPTY_PLAN, env: [["OPENCODE_CONFIG_CONTENT", '{"shell":"bash","model":"m"}']] });
    expect(JSON.parse(plan.env[0]![1])).toEqual({ shell: "powershell", model: "m" });
  });
});
