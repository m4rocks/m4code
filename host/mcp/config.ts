/**
 * Live config for a session's MCP server: the subagent targets and tools off, as the host now computes them. The host
 * writes `bridge/config/<session id>.json` when a setting that changes them does; the server polls the file and sends
 * `notifications/tools/list_changed` when what it lists changes.
 */
import { rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { isObject } from "../base/json.ts";
import { safeFileStem, writeAtomic } from "../datadir.ts";

/** Environment variable naming the session's config file; missing means the launch env is the whole config. */
export const CONFIG_ENV = "M4CODE_CONFIG_FILE";

/** What the host pushes to a running session's MCP server. */
export interface McpConfig {
  readonly targets: readonly string[];
  readonly off: readonly string[];
}

export function configPath(data: string, sessionId: string): string {
  return join(data, "bridge", "config", `${safeFileStem(sessionId)}.json`);
}

/** Host side: write a session's live config, so its server picks the change up on its next poll. */
export function writeConfig(data: string, sessionId: string, config: McpConfig): void {
  writeAtomic(configPath(data, sessionId), JSON.stringify(config));
}

/** Host side: remove a session's live config file. Throws if the file is there but cannot be removed. */
export function removeConfig(data: string, sessionId: string): void {
  rmSync(configPath(data, sessionId), { force: true });
}

const strings = (value: unknown): readonly string[] | null =>
  Array.isArray(value) && value.every((item) => typeof item === "string") ? value : null;

/** Server side: read the pushed config, or null when there is none yet or it does not parse. */
export async function readConfig(path: string): Promise<McpConfig | null> {
  const raw = await readFile(path, "utf8").catch(() => null);
  if (raw === null) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isObject(value)) return null;
  const targets = strings(value["targets"]);
  const off = strings(value["off"]);
  return targets === null || off === null ? null : { targets, off };
}
