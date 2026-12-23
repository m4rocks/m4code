import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { Effect } from "effect";
import { describe, expect, it } from "vite-plus/test";

import { launch } from "../acp/connection.ts";
import { initializeParams } from "../acp/messages.ts";
import { defaultSettings } from "../../store/settings.ts";
import { availableMode, nativeMode } from "../permission.ts";
import { scratch, throwawayHome } from "../test-kit.ts";
import { Thread } from "../thread/thread.ts";
import { rewriteUpdate, vibe } from "./adapter.ts";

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

  it("refuses a read-only child, and text generation", async () => {
    const prepare = (childEdits: boolean) =>
      run(
        vibe.prepare({ cwd: ".", name: null, childEdits, settings: defaultSettings(), executableOverride: null, chrome: false, off: [] }),
      );
    await expect(prepare(false)).rejects.toThrow(READ_ONLY);
    await expect(prepare(true)).resolves.toBeDefined();
    await expect(run(vibe.textGeneration("."))).rejects.toThrow("Vibe has no tool-free ACP launch for background text generation.");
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
