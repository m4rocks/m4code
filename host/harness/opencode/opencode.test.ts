import { join } from "node:path";

import { Effect } from "effect";
import { describe, expect, it } from "vite-plus/test";

import { defaultSettings } from "../../store/settings.ts";
import { scratch, throwawayHome, WINDOWS } from "../test-kit.ts";
import { childUpdate, managedConfig, opencode, readOnlyConfig } from "./adapter.ts";

const folder = scratch("opencode");
throwawayHome(() => folder("home"));
const run = Effect.runPromise;
const config = async (inherited?: string, session?: string) => JSON.parse(await run(managedConfig(inherited, session))) as Record<string, unknown>;

const READ_ONLY = {
  "*": "deny",
  read: "allow",
  glob: "allow",
  grep: "allow",
  list: "allow",
  m4code_lsp_diagnostics: "allow",
  m4code_lsp_definition: "allow",
  m4code_lsp_references: "allow",
  m4code_lsp_symbols: "allow",
  m4code_lsp_hover: "allow",
  m4code_architecture_map: "allow",
  m4code_architecture_lookup: "allow",
  m4code_workspace_context: "allow",
};

describe("OpenCode's config", () => {
  it("overrides compaction and keeps the user's config and a child's permissions", async () => {
    const value = await config(
      '{"model":"provider/model","compaction":{"auto":true,"keep":{"tokens":24000}},"provider":{"local":{}}}',
      JSON.stringify(readOnlyConfig()),
    );
    expect(value["model"]).toBe("provider/model");
    expect(value["compaction"]).toEqual({ auto: false, background: false, keep: { tokens: 24000 } });
    expect(value).toHaveProperty("agent.build.permission", READ_ONLY);
    expect(value).toHaveProperty("agent.plan.permission", READ_ONLY);
    expect(value["permission"]).toEqual({ ...READ_ONLY, question: "deny" });
    expect(value["provider"]).toEqual({ local: {} });
    await expect(config("[]")).rejects.toThrow("OpenCode inline config must be a JSON object");
    await expect(config('{"compaction":false}')).rejects.toThrow("OpenCode compaction config must be an object.");
  });

  it("merges the user's agents under either config era instead of dropping them", async () => {
    const value = await config(
      '{"agent":{"reviewer":{"mode":"subagent"}},"agents":{"reviewer2":{"mode":"subagent"}}}',
      JSON.stringify(readOnlyConfig()),
    );
    expect(value["agent"]).toHaveProperty("reviewer.mode", "subagent");
    expect(value["agent"]).toHaveProperty("build.permission", READ_ONLY);
    expect(value["agent"]).toHaveProperty("plan.permission", READ_ONLY);
    expect(value["agents"]).toHaveProperty("reviewer2.mode", "subagent");
    await expect(config('{"agent":false}')).rejects.toThrow("OpenCode agent config must be an object.");
  });

  it("switches the question tool off also when one word stood for every permission", async () => {
    expect((await config('{"permission":"allow"}'))["permission"]).toEqual({ "*": "allow", question: "deny" });
    expect((await config(""))["permission"]).toEqual({ question: "deny" });
  });

  it("is set for every session, denying for a read-only child", async () => {
    const input = (childEdits: boolean | null) => ({
      cwd: ".",
      name: null,
      childEdits,
      settings: defaultSettings(),
      executableOverride: null,
      chrome: false,
      off: [],
    });
    const env = async (childEdits: boolean | null) => {
      const plan = await run(opencode.prepare(input(childEdits)));
      expect(plan.env.map(([name]) => name)).toEqual(["OPENCODE_CONFIG_CONTENT"]);
      return JSON.parse(plan.env[0]![1]) as Record<string, unknown>;
    };
    expect(await env(false)).toHaveProperty("default_agent", "build");
    expect(await env(true)).not.toHaveProperty("default_agent");
  });

  it("denies everything while generating text", async () => {
    process.env["OPENCODE_CONFIG_CONTENT"] = '{"model":"m"}';
    const plan = await run(opencode.textGeneration("."));
    expect(JSON.parse(plan.env[0]![1])).toEqual({
      model: "m",
      default_agent: "build",
      permission: { "*": "deny" },
      agent: { build: { permission: { "*": "deny" } }, title: { disable: true } },
      agents: { title: { disabled: true } },
    });
  });

  it("turns the hidden title agent off under both config eras, keeping the user's own agents", async () => {
    const empty = await config("");
    expect(empty["agent"]).toEqual({ title: { disable: true } });
    expect(empty["agents"]).toEqual({ title: { disabled: true } });
    const kept = await config('{"agent":{"title":{"model":"legacy/model"}},"agents":{"reviewer":{"mode":"subagent"},"title":{"model":"provider/model"}}}');
    expect(kept["agent"]).toEqual({ title: { model: "legacy/model", disable: true } });
    expect(kept["agents"]).toEqual({ reviewer: { mode: "subagent" }, title: { model: "provider/model", disabled: true } });
    await expect(config('{"agents":false}')).rejects.toThrow("OpenCode agents config must be an object.");
    // A one-shot text run is a new session too, so it gets the same override.
    process.env["OPENCODE_CONFIG_CONTENT"] = '{"agents":{"title":{"model":"m"}}}';
    const plan = await run(opencode.textGeneration("."));
    const generated = JSON.parse(plan.env[0]![1]) as Record<string, unknown>;
    expect(generated["agents"]).toEqual({ title: { model: "m", disabled: true } });
    expect(generated["agent"]).toEqual({ build: { permission: { "*": "deny" } }, title: { disable: true } });
  });

  it("lives in the XDG folder on Unix, else in .config", () => {
    const xdg = process.env["XDG_CONFIG_HOME"]!;
    expect(opencode.configRoot("/h")).toBe(WINDOWS ? join("/h", ".config", "opencode") : join(xdg, "opencode"));
    expect(opencode.globalSkills("/h")).toBe(join(opencode.configRoot("/h"), "skills"));
  });
});

// The shapes OpenCode 2.3.2 sends (`packages/cli/src/acp/child.ts`).
describe("a child's run", () => {
  const METHOD = "opencode/session/child_update";
  const base = { rootSessionId: "root", childSessionId: "ses_child", parentSessionId: "root", depth: 1, title: "Explore" };
  const sent = (extra: object) => childUpdate(METHOD, { ...base, ...extra }) as Record<string, unknown>[];

  it("routes its status and steps to its projected child thread", () => {
    expect(opencode.protocol.clientMeta).toEqual({ "opencode/child-session-updates": true });
    const started = sent({ type: "status", status: "running" });
    expect(started[0]).toMatchObject({ toolCallId: "ses_child:run", _meta: { m4code: { background: true, subagent: "opencode" } } });

    const step = { sessionUpdate: "tool_call", toolCallId: "ses_child:call_1", title: "Explore: Read a.rs", kind: "read" };
    expect(sent({ type: "update", update: step })).toEqual([
      { ...step, _meta: { m4code: { subagentCallId: "ses_child:run", subagentTitle: "Explore" } } },
    ]);
    const said = { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "I found it" } };
    expect(sent({ type: "update", update: said })[0]).toHaveProperty("_meta.m4code.subagentCallId", "ses_child:run");
    expect(sent({ type: "update", update: { sessionUpdate: "usage_update" } })).toEqual([]);

    const failed = sent({ type: "status", status: "failed", error: { type: "x", message: "Rate limited" } });
    expect(failed[0]).toMatchObject({ status: "failed", _meta: { m4code: { background: false } } });
    expect(failed[0]).toHaveProperty("content.0.content.text", "Rate limited");
    expect(sent({ type: "status", status: "completed" })[0]).toHaveProperty("content.0.content.text", "Finished.");
    expect(sent({ type: "status", status: "interrupted" })[0]).toMatchObject({ status: "failed" });
    expect(sent({ type: "status", status: "created", title: " " })[0]).toMatchObject({ title: "Subagent" });
    expect(childUpdate(`_${METHOD}`, { ...base, type: "status", status: "created" })).toHaveLength(1);
    expect(childUpdate("other/method", base)).toEqual([]);
    expect(childUpdate(METHOD, { type: "status", status: "created" })).toEqual([]);
  });

  it("reports compaction in the words m4code reads", () => {
    const update = { sessionUpdate: "session_info_update", _meta: { "opencode/compaction": { status: "failed", error: { message: "no" } } } };
    expect(opencode.protocol.rewriteUpdate(update)).toEqual({ sessionUpdate: "_m4code/compacted", error: "no" });
    const title = { sessionUpdate: "session_info_update", title: "x" };
    expect(opencode.protocol.rewriteUpdate(title)).toBe(title);
  });
});

it("reads its credentials list as the signed-in account, and an empty list as signed out", () => {
  const status = opencode.signIn.status;
  if (status === null || !("read" in status)) throw new Error("opencode's sign-in status runs a command");
  const read = status.read;
  // Free models run with zero credentials: the status is shown in Settings but never blocks.
  expect(opencode.signIn.optional).toBe(true);
  expect(read(true, "Credentials ~/.local/share/opencode/auth.json\n● Anthropic\n1 credential\n", "")).toEqual({ authenticated: true, account: "Anthropic" });
  expect(read(true, "Credentials ~/.local/share/opencode/auth.json\n0 credentials\n", "")).toEqual({ authenticated: false, account: null });
});
