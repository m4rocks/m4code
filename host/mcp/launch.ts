/** How a session's agent gets m4code's MCP server: which tools it has, its environment and its instructions. */
import { createHash, randomBytes } from "node:crypto";
import { resolve } from "node:path";

import { Effect } from "effect";

import type { Harness } from "@/protocol/Harness";

import type { SubagentTools } from "../agents/subagents.ts";
import type { Architecture } from "../architecture/architecture.ts";
import type { Host } from "../host.ts";
import { ownCommand } from "../platform/process.ts";
import type { LaunchSupport } from "../session/ports.ts";
import { MCP_ONLY, OUTSIDE_TOOLS, PROJECT_ONLY, SHORT_WAIT, toolsOff } from "./features.ts";
import { configPath, CONFIG_ENV, removeConfig } from "./config.ts";
import { registerBridgeSecret } from "./files.ts";
import { promptGuidance, sessionInstructions } from "./instructions.ts";
import { listedTools, MCP_FLAG, PROFILE_ENV, RECORD_ENV, SECRET_ENV, TARGETS_ENV, TOOLS_OFF_ENV, WORKSPACE_ENV } from "./server.ts";
import { workspace } from "./workspace.ts";

/** Thread metadata key holding the session-specific off flags a settings push must preserve. */
export const SESSION_OFF_META = "mcpSessionOff";

export interface McpNeeds {
  readonly subagents: Pick<SubagentTools, "targets">;
  readonly architecture: Pick<Architecture, "hasMap">;
}

export type McpSupport = Pick<LaunchSupport, "toolsOff" | "tools" | "promptGuidance" | "subagentTargets">;

export const createMcp = (host: Host, needs: McpNeeds): McpSupport => ({
  // Hides what could do nothing in this session, to keep the prompt lean.
  toolsOff: ({ thread, folder }) =>
    Effect.gen(function* () {
      const { hasAvailableServer } = yield* Effect.promise(() => import("../lsp/pool.ts"));
      const settings = host.settings.current;
      const { mcpOff, toolTimeoutMs } = host.adapter(thread.harness);
      const settingsOff = toolsOff(settings.m4code_tools_off, toolTimeoutMs === undefined ? mcpOff : [...mcpOff, SHORT_WAIT]);
      const alone = host.db.peers().length === 0 && host.peerBook.discovered.length === 0;
      const permission = thread.permission ?? settings.new_session.permission_mode ?? "auto";
      const useless: readonly (readonly [string, boolean])[] = [
        ["list_devices", alone],
        ["set_session_device", alone],
        ["architecture", !(yield* needs.architecture.hasMap(folder))],
        ["lsp", !(yield* hasAvailableServer(folder))],
        ["check", permission === "read-only"],
        ["secrets", permission === "read-only"],
        [PROJECT_ONLY, thread.projectOnly === true],
        ...OUTSIDE_TOOLS.map((tool) => [tool, thread.projectOnly === true] as const),
      ];
      // Session-specific flags a settings push must never re-enable; stored so pushMcpConfig can merge them back.
      const sessionOff = useless.flatMap(([name, yes]) => (yes && !settingsOff.includes(name) ? [name] : []));
      host.db.updateThreadMeta(thread.id, (meta) => {
        meta[SESSION_OFF_META] = sessionOff;
      });
      return [...settingsOff, ...sessionOff];
    }),
  tools: ({ thread, folder, profile, targets, off }) =>
    Effect.sync(() => {
      // A stale config file from an earlier run must not override this launch's env on the first poll.
      removeConfig(host.data, thread.id);
      const own = ownCommand();
      const context = JSON.stringify(workspace(folder, null));
      const secret = randomBytes(32).toString("hex");
      registerBridgeSecret(thread.id, secret);
      const env: (readonly [string, string])[] = [
        ...Object.entries(own.env),
        [RECORD_ENV, thread.id],
        [SECRET_ENV, secret],
        [TOOLS_OFF_ENV, off.join(",")],
        ["M4CODE_DATA_DIR", resolve(host.data)],
        [TARGETS_ENV, targets.join(",")],
        [CONFIG_ENV, configPath(host.data, thread.id)],
        // Always said, so that a profile inherited from a parent agent never stands in for this session's.
        [PROFILE_ENV, profile],
        [WORKSPACE_ENV, context],
      ];
      const listed = JSON.stringify(listedTools(off, profile, targets, true));
      const revision = createHash("sha256").update(listed).digest("hex").slice(0, 12);
      return {
        server: { command: own.program, args: [...own.args, MCP_FLAG], env, revision },
        instructions: sessionInstructions(off, profile, targets.length > 0, context),
      };
    }),
  promptGuidance: (off, profile, hasTargets) => off.includes(MCP_ONLY) ? null : promptGuidance(off, profile, hasTargets),
  subagentTargets: (harness: Harness) => needs.subagents.targets(harness),
});
