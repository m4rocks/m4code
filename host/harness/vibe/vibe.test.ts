import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { Effect } from "effect";
import { describe, expect, it } from "vite-plus/test";

import { launch } from "../acp/connection.ts";
import { initializeParams } from "../acp/messages.ts";
import { AUTH_UNKNOWN, type Provider } from "../adapter.ts";
import { defaultSettings } from "../../store/settings.ts";
import { installCommand } from "../maintenance.ts";
import { availableMode, nativeMode } from "../permission.ts";
import { scratch, throwawayHome } from "../test-kit.ts";
import { Thread } from "../thread/thread.ts";
import { vibeSignIn } from "./auth.ts";
import { rewriteUpdate, vibe } from "./adapter.ts";
import { LAUNCH_ENV } from "./env.ts";
import { parseVibeAccount, vibeLimits } from "./usage.ts";

const folder = scratch("vibe");
throwawayHome(() => folder("home"));
const run = Effect.runPromise;
const READ_ONLY = "Vibe's Ask policy can allow writes. Vibe has no read-only ACP mode.";

describe("Vibe", () => {
  it("names its native subagents", () => {
    const start = {
      sessionUpdate: "tool_call",
      toolCallId: "a",
      kind: "think",
      _meta: { effect_kind: "subagent" },
      rawInput: { agent: "explore", task: "Inspect" },
    };
    expect(rewriteUpdate(start)).toHaveProperty("_meta.m4code.subagent", "explore");
    const progress = {
      sessionUpdate: "tool_call_update",
      toolCallId: "a",
      _meta: { effect_kind: "subagent", agent: "explore", child_session_id: "child" },
    };
    expect(rewriteUpdate(progress)).toMatchObject({ _meta: { m4code: { subagent: "explore" }, child_session_id: "child" } });
    const other = { sessionUpdate: "tool_call", _meta: { effect_kind: "tool", agent: "explore" } };
    expect(rewriteUpdate(other)).toBe(other);
  });

  it("keeps a compaction call's id, and leaves out the manual command's checkpoint", () => {
    const start = { sessionUpdate: "tool_call", toolCallId: "c", status: "in_progress", title: "Compacting conversation history..." };
    expect(rewriteUpdate(start)).toEqual({ sessionUpdate: "_m4code/compacting", toolCallId: "c" });
    const manual = { _meta: { checkpoint_kind: "compaction" }, rawInput: { trigger: "manual" } };
    expect(vibe.protocol.ignoreUpdate(manual)).toBe(true);
    expect(vibe.protocol.ignoreUpdate({ ...manual, rawInput: { trigger: "auto" } })).toBe(false);
    expect(vibe.protocol.compactRefusals).toContain("No conversation history to compact yet.");
  });

  it("has two approval policies and no read-only mode", () => {
    expect(availableMode(vibe, "read-only", [])).toEqual({ refusal: READ_ONLY });
    expect(nativeMode(vibe, "auto")).toBe("ask");
    expect(nativeMode(vibe, "full-access")).toBe("auto-approve");
    expect(availableMode(vibe, "full-access", [["ask", "Ask"]])).toHaveProperty("refusal");
  });

  it("refuses a read-only child", async () => {
    const prepare = (childEdits: boolean) =>
      run(
        vibe.prepare({ cwd: ".", name: null, childEdits, settings: defaultSettings(), executableOverride: null, chrome: false, off: [] }),
      );
    await expect(prepare(false)).rejects.toThrow(READ_ONLY);
    await expect(prepare(true)).resolves.toBeDefined();
  });

  it("generates text with every tool refused, and nothing of the user's started", async () => {
    const plan = await run(vibe.textGeneration("."));
    expect(Object.fromEntries(plan.env)).toEqual({
      ...Object.fromEntries(LAUNCH_ENV),
      VIBE_DISABLED_TOOLS: '["*"]',
      VIBE_ENABLE_BACKGROUND_PROCESSES: "false",
      VIBE_ENABLE_SUBAGENTS: "false",
      VIBE_ENABLE_MCP: "false",
      VIBE_ENABLE_CONNECTORS: "false",
    });
  });

  it("launches vibe-acp with Vibe's own title calls and update checks off", async () => {
    const plan = await run(
      vibe.prepare({ cwd: ".", name: null, childEdits: true, settings: defaultSettings(), executableOverride: null, chrome: false, off: [] }),
    );
    expect(plan.env).toEqual(LAUNCH_ENV);
    // The plan keeps its env once m4code's MCP server is added, and the model probe gets the same overrides.
    const withMcp = await run(vibe.configureMcp({ command: "m4code", args: [], env: [] }, plan));
    expect(withMcp.env).toEqual(LAUNCH_ENV);
    expect(await run(vibe.probeEnv(null))).toEqual(LAUNCH_ENV);
  });

  it("turns Vibe's commit signature off only when Credit agents is off", async () => {
    const prepare = (disable_agent_attribution: boolean) =>
      run(
        vibe.prepare({
          cwd: ".",
          name: null,
          childEdits: true,
          settings: { ...defaultSettings(), disable_agent_attribution },
          executableOverride: null,
          chrome: false,
          off: [],
        }),
      );
    expect((await prepare(false)).env).toEqual(LAUNCH_ENV);
    expect((await prepare(true)).env).toEqual([...LAUNCH_ENV, ["VIBE_INCLUDE_COMMIT_SIGNATURE", "false"]]);
  });

  it("takes m4code's tools over stdio", async () => {
    const tools = { command: "m4code", args: [], env: [["A", "b"]] as const };
    const plan = await run(vibe.configureMcp(tools, { permission: null, options: [], env: [], args: [], meta: null, mcpServers: [] }));
    expect(plan.mcpServers).toEqual([{ name: "m4code", command: "m4code", args: [], env: [{ name: "A", value: "b" }] }]);
  });

  it("reports its options and updates in ACP's own words", () => {
    const thread = new Thread();
    thread.applySession({
      configOptions: [
        { id: "model", category: "model", currentValue: "devstral" },
        { id: "thinking", category: "thought_level", currentValue: "high" },
      ],
    });
    expect(thread.option("model")?.current).toBe("devstral");
    expect(thread.option("thought_level")?.id).toBe("thinking");
    thread.apply({ sessionUpdate: "usage_update", used: 42, size: 128000 });
    expect(thread.context).toEqual([42, 128000]);
    thread.apply({ sessionUpdate: "plan", entries: [{ content: "Inspect", status: "pending" }] });
    expect(thread.plan[0]?.text).toBe("Inspect");
  });

  it("keeps its config where VIBE_HOME says, with ~ as the home folder", () => {
    const at = (value: string) => {
      process.env["VIBE_HOME"] = value;
      return vibe.configRoot("/h");
    };
    expect(at("")).toBe(join("/h", ".vibe"));
    expect(at("~/v")).toBe(join("/h", "v"));
    expect(at("~")).toBe(join("/h"));
    expect(at("rel")).toBe(resolve("rel"));
    expect(at("~other")).toBe(resolve("~other"));
  });

  it("uses vibe for sign-in and logout, and forces uv tool upgrades", () => {
    expect(vibe.signIn.program).toBe("vibe");
    expect(vibe.signIn.args).toEqual(["--setup"]);
    expect(vibe.signIn.logoutArgs).toEqual(["logout"]);
    expect(installCommand(vibe)).toBe("uv tool install --upgrade --force mistral-vibe");
  });

  it("reads monthly and weekly limits from _account/read", () => {
    const seenAt = 1_798_226_000;
    const parsed = parseVibeAccount(
      {
        status: "ready",
        plan: { kind: "chat", name: "INDIVIDUAL", title: "Pro" },
        budget: {
          usagePercentage: 10.4312,
          resetAt: "2027-01-01T00:00:00Z",
          paygEnabled: false,
          windows: [
            { name: "day", usagePercentage: 50, resetsAt: "2026-12-26T00:00:00Z" },
            { name: "week", usagePercentage: 25, resetsAt: "2026-12-28T00:00:00Z" },
          ],
        },
      },
      seenAt,
    );
    expect(parsed).toEqual({
      five_hour: null,
      seven_day: { utilization: Math.fround(0.25), resets_at: Date.parse("2026-12-28T00:00:00Z") / 1000, seen_at: seenAt },
      subscription_month: {
        utilization: Math.fround(0.104312),
        resets_at: Date.parse("2027-01-01T00:00:00Z") / 1000,
        seen_at: seenAt,
        minutes: 31 * 24 * 60,
      },
    });

    // Weekly window before the first request has resetsAt: null and 0% usage.
    const unstartedWeek = parseVibeAccount(
      {
        budget: {
          usagePercentage: 120,
          resetAt: "2027-01-01T00:00:00Z",
          windows: [{ name: "week", usagePercentage: -5, resetsAt: null }],
        },
      },
      seenAt,
    );
    expect(unstartedWeek?.subscription_month?.utilization).toBe(1);
    expect(unstartedWeek?.seven_day).toEqual({ utilization: 0, resets_at: null, seen_at: seenAt });

    // API-key or signed-out accounts have no Vibe plan budget.
    expect(parseVibeAccount({ status: "ready", budget: null }, seenAt)).toBeNull();
    expect(parseVibeAccount(null, seenAt)).toBeNull();
  });
});

/** A scripted vibe-acp: answers every request, and fails `_account/read` with the code M4CODE_TEST_ACCOUNT_ERROR names. */
const FAKE_ACP = `
let buffer = "";
process.stdin.on("data", (chunk) => {
  buffer += chunk.toString("utf8");
  let at;
  while ((at = buffer.indexOf("\\n")) >= 0) {
    const line = buffer.slice(0, at);
    buffer = buffer.slice(at + 1);
    if (line.trim() === "") continue;
    let message;
    try { message = JSON.parse(line); } catch { continue; }
    if (message.id === undefined) continue;
    let reply;
    if (message.method === "_account/read") {
      const code = Number(process.env.M4CODE_TEST_ACCOUNT_ERROR ?? "0");
      reply = code === 0
        ? { jsonrpc: "2.0", id: message.id, result: null }
        : { jsonrpc: "2.0", id: message.id, error: { code, message: "the account read failed" } };
    } else if (message.method === "session/new") {
      reply = { jsonrpc: "2.0", id: message.id, result: { sessionId: "s1" } };
    } else if (message.method === "_auth/status") {
      reply = { jsonrpc: "2.0", id: message.id, result: { authenticated: process.env.M4CODE_TEST_AUTH !== "false" } };
    } else {
      reply = { jsonrpc: "2.0", id: message.id, result: {} };
    }
    process.stdout.write(JSON.stringify(reply) + "\\n");
  }
});
`;

describe("the account read", () => {
  const script = join(folder("fake-acp"), "fake-vibe-acp.mjs");
  writeFileSync(script, FAKE_ACP);
  const provider: Provider = {
    program: process.execPath,
    args: [script],
    windowsFallback: null,
    missing: "the fake vibe-acp was not found",
    resumesAfterBackground: false,
  };

  it("reads an older vibe-acp without _account/read as no budget", async () => {
    process.env["M4CODE_TEST_ACCOUNT_ERROR"] = "-32601";
    await expect(run(vibeLimits(provider))).resolves.toEqual([]);
  });

  it("fails the read when _account/read errors, so the stored readings stay", async () => {
    process.env["M4CODE_TEST_ACCOUNT_ERROR"] = "-32603";
    await expect(run(vibeLimits(provider))).rejects.toThrow("the account read failed");
  });
});

describe("the sign-in reading", () => {
  const script = join(folder("fake-acp"), "fake-vibe-acp.mjs");
  writeFileSync(script, FAKE_ACP);
  const provider: Provider = {
    program: process.execPath,
    args: [script],
    windowsFallback: null,
    missing: "the fake vibe-acp was not found",
    resumesAfterBackground: false,
  };

  it("reads signed in and signed out from _auth/status", async () => {
    process.env["M4CODE_TEST_AUTH"] = "true";
    expect(await run(vibeSignIn(provider))).toEqual({ authenticated: true, account: null });
    process.env["M4CODE_TEST_AUTH"] = "false";
    expect(await run(vibeSignIn(provider))).toEqual({ authenticated: false, account: null });
    delete process.env["M4CODE_TEST_AUTH"];
  });

  it("says nothing when vibe-acp cannot be found", async () => {
    expect(await run(vibeSignIn({ ...provider, program: join(folder("fake-acp"), "gone") }))).toEqual(AUTH_UNKNOWN);
  });
});

// Needs the real vibe-acp on PATH, as the Rust test does; skipped where it is not installed.
const vibeOnPath = (() => {
  try {
    execFileSync(process.platform === "win32" ? "where" : "which", ["vibe-acp"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

it.skipIf(!vibeOnPath)("the installed vibe-acp answers initialize with the capabilities m4code uses", { timeout: 60_000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), "vibe-acp-"));
  const reply = (await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const connection = yield* launch({ program: "vibe-acp", args: [], cwd: home, env: { ...process.env, VIBE_HOME: home } }, () => {});
        const answer = yield* connection.request("initialize", initializeParams());
        yield* connection.terminate;
        return answer;
      }),
    ),
  )) as { agentCapabilities: { promptCapabilities: { image: boolean }; loadSession: boolean; sessionCapabilities: Record<string, unknown> } };
  const capabilities = reply.agentCapabilities;
  expect(capabilities.promptCapabilities.image).toBe(true);
  expect(capabilities.loadSession).toBe(true);
  expect(capabilities.sessionCapabilities["fork"]).toBeTypeOf("object");
  expect(capabilities.sessionCapabilities["delete"]).toBeTypeOf("object");
});

it.skipIf(!vibeOnPath)("reads live account budget from vibe-acp without error", { timeout: 60_000 }, async () => {
  const pools = await run(vibeLimits(vibe.provider!));
  expect(Array.isArray(pools)).toBe(true);
});
