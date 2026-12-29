/**
 * m4code's instructions as part of Vibe's system prompt. Vibe never shows the model an MCP server's own instructions, and
 * takes none over ACP, but an agent file's `instructions` go after its own prompt. So the process m4code launches is
 * offered an agent that is Vibe's default plus that text, kept in m4code's data, and a session on Vibe's default moves to
 * it. Asking Vibe, rather than naming a default agent, leaves the user's own choice of agent and limits on them alone.
 */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

import type { ConfigOption } from "@/protocol/ConfigOption";

import { writeAtomic } from "../../datadir.ts";
import type { Environment } from "../adapter.ts";

const AGENT = "m4code";

/** The agent folders the user's environment already names; Vibe ignores a value that is not a list. */
function inheritedPaths(): string[] {
  try {
    const paths: unknown = JSON.parse(process.env["VIBE_AGENT_PATHS"] ?? "[]");
    return Array.isArray(paths) ? paths.filter((path) => typeof path === "string") : [];
  } catch {
    return [];
  }
}

/** The environment that offers an agent with `instructions`; none when the user rewrote Vibe's default agent, which ours
 * would leave out. */
export function guidanceEnv(instructions: string, data: string, configRoot: string, cwd: string): Environment {
  if ([configRoot, join(cwd, ".vibe")].some((root) => existsSync(join(root, "agents", "default.toml")))) return [];
  // One folder per text, so that sessions with different tools never rewrite each other's file.
  const folder = resolve(data, "vibe-agents", createHash("sha256").update(instructions).digest("hex").slice(0, 16));
  const file = join(folder, `${AGENT}.toml`);
  // A JSON string is a TOML basic string.
  if (!existsSync(file)) writeAtomic(file, `display_name = "m4code"\ninstructions = ${JSON.stringify(instructions)}\n`);
  return [["VIBE_AGENT_PATHS", JSON.stringify([folder, ...inheritedPaths()])]];
}

/** Moves a session on Vibe's default agent to m4code's, where Vibe offers it. */
export function guidedAgent(config: readonly ConfigOption[]): { readonly id: string; readonly value: string } | null {
  const option = config.find(({ id }) => id === "agent");
  return option?.current === "default" && option.choices.some(([value]) => value === AGENT) ? { id: option.id, value: AGENT } : null;
}
