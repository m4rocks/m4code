/** Which adapter runs which harness, and the agent a dev or test host runs in place of all of them. */
import { statSync } from "node:fs";

import { Effect } from "effect";

import type { Harness } from "@/protocol/Harness";

import type { Failure } from "../base/errors.ts";
import type { Adapter, Server } from "./adapter.ts";
import { antigravity } from "./antigravity/adapter.ts";
import { claude } from "./claude/adapter.ts";
import { codex } from "./codex/adapter.ts";
import { opencode } from "./opencode/adapter.ts";
import { vibe } from "./vibe/adapter.ts";

const BY_HARNESS: Readonly<Record<Harness, Adapter>> = { claude, codex, opencode, antigravity, vibe };

/** Every adapter, in the order harnesses are listed. */
export const ADAPTERS: readonly Adapter[] = Object.values(BY_HARNESS);

export const adapterOf = (harness: Harness): Adapter => BY_HARNESS[harness];

/** A path, which may hold spaces, or a command with arguments. */
export function parseOverride(server: string): Server | null {
  try {
    if (statSync(server).isFile()) return { program: server, args: [] };
  } catch {
    // Not a file: a command.
  }
  const [program, ...args] = server.split(/\s+/).filter((part) => part !== "");
  return program === undefined ? null : { program, args };
}

/** The agent a dev or test host runs in place of every harness's own (`M4CODE_ACP_SERVER`). */
export function overrideServer(): Server | null {
  const set = process.env["M4CODE_ACP_SERVER"];
  return set === undefined ? null : parseOverride(set);
}

/** The server a one-off connection runs: the override when one is set, as sessions use, otherwise the adapter's own. */
export const serverOf = (adapter: Adapter): Effect.Effect<Server, Failure> =>
  Effect.suspend(() => {
    const override = overrideServer();
    return override === null ? adapter.server : Effect.succeed(override);
  });
