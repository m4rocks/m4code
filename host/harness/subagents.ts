/**
 * What adapters share: finding their programs, the server of a harness that runs the same way as a subagent, and the
 * hooks most of them answer alike. Cross-harness delegation runs through m4code's MCP server (`spawn_subagent`).
 */
import { statSync } from "node:fs";
import { join } from "node:path";

import { Effect } from "effect";

import { type Failure, failure } from "../base/errors.ts";
import { at } from "../base/json.ts";
import { type SessionTools, stdioServer } from "../mcp/session.ts";
import { childEnv } from "../platform/command.ts";
import { ensureLoginPath, findExecutable, loginPathEnv, reloadPath } from "../platform/find.ts";
import type { Environment, LiveSteering, Provider, Server, SessionPlan } from "./adapter.ts";

/** `name` on the PATH; a desktop launch's PATH may lack what only the login shell's startup files add. */
export const find = (name: string): Effect.Effect<string | null> =>
  Effect.flatMap(findExecutable(name), (found) =>
    found !== null ? Effect.succeed(found) : Effect.andThen(ensureLoginPath, findExecutable(name)),
  );

let reading: Promise<void> | null = null;

/** Reads the PATH again, once for everyone who asks while it is being read. */
const readPathAgain: Effect.Effect<void> = Effect.suspend(() => {
  reading ??= Effect.runPromise(reloadPath).finally(() => (reading = null));
  const current = reading;
  return Effect.promise(() => current);
});

/**
 * The program on the PATH. A desktop launch has a minimal PATH, so OpenCode or Node installed since m4code started,
 * or put on the PATH only by the shell's startup files, turns up once the PATH is read again.
 */
export const locateReloading = (program: string): Effect.Effect<string | null> =>
  Effect.flatMap(findExecutable(program), (found) =>
    found !== null ? Effect.succeed(found) : Effect.andThen(readPathAgain, findExecutable(program)),
  );

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * Where an agent's ACP server is: on the PATH, or where its Windows installer puts it, which a desktop launch's PATH
 * may not include yet.
 */
export const locate = (provider: Provider): Effect.Effect<string | null> =>
  Effect.map(locateReloading(provider.program), (found) => {
    if (found !== null) return found;
    const local = process.env["LOCALAPPDATA"];
    if (process.platform !== "win32" || provider.windowsFallback === null || !local) return null;
    const installed = join(local, provider.windowsFallback);
    return isFile(installed) ? installed : null;
  });

/** The server of a harness that shares its ACP server with a subagent provider. */
export const subagentServer = (provider: Provider): Effect.Effect<Server, Failure> =>
  Effect.flatMap(locate(provider), (program) =>
    program === null ? Effect.fail(failure(provider.missing)) : Effect.succeed({ program, args: provider.args }),
  );

/** The environment of a program m4code runs for an adapter: ours, the login shell's PATH, and `extra` on top. */
export const agentEnv = (extra: Environment = []): Effect.Effect<NodeJS.ProcessEnv> =>
  Effect.map(loginPathEnv, (path) => childEnv({ ...path, ...Object.fromEntries(extra) }));

export const stdioMcp = (tools: SessionTools, plan: SessionPlan): Effect.Effect<SessionPlan> =>
  Effect.succeed({ ...plan, mcpServers: [...plan.mcpServers, stdioServer("m4code", tools)] });

export const noProbeEnv = (): Effect.Effect<Environment> => Effect.succeed([]);

export const noLaunchArgs = (): readonly string[] => [];

/**
 * Standard ACP `_session/steering` negotiation from `initialize`. A server that does not advertise it gets
 * interrupt-and-restart rather than a wait for the whole turn to finish.
 */
export const sessionSteering = (initialized: unknown): LiveSteering =>
  at(initialized, "_meta", "steering", "supported") === true ? "sessionSteering" : "interruptRestart";

/** Whether an update is a chunk of the agent's own words that `drop` says to leave out. */
export function isAgentText(update: unknown, drop: (text: string) => boolean): boolean {
  if (at(update, "sessionUpdate") !== "agent_message_chunk") return false;
  const words = at(update, "content", "text");
  return drop(typeof words === "string" ? words : "");
}
