/**
 * m4code's own MCP server, one process for each agent session, speaking newline-delimited JSON-RPC over stdio. It lists
 * the tools its session may use and passes their calls to the host; the session's launch tells it what it is.
 */
import { createInterface } from "node:readline";

import { messageOf } from "../base/errors.ts";
import { at, isObject, text } from "../base/json.ts";
import { VERSION } from "../base/version.ts";
import { dataDir } from "../datadir.ts";
import { type McpProfile, parseProfile } from "../session/ports.ts";
import { HARNESSES } from "../store/wire.ts";
import { CONFIG_ENV, readConfig } from "./config.ts";
import { isAvailable } from "./features.ts";
import { type Answer, askHost, SECRET_PATIENCE_MS, writeAttachment } from "./files.ts";
import { sessionInstructions } from "./instructions.ts";
import { CHECK_TOOLS, OWN_TOOLS, SECRET_TOOLS, UNASKED_TOOLS, WORKSPACE_TOOL } from "./tool-names.ts";
import { allTools, type Tool, WORKSPACE } from "./tools.ts";
import { workspace } from "./workspace.ts";

export const MCP_FLAG = "--mcp-title";
/** m4code's own id of the session. Unlike Claude's session id it survives `/clear`. */
export const RECORD_ENV = "M4CODE_RECORD";
/** Comma-separated names of what the server leaves out of this session. Missing means nothing is off. */
export const TOOLS_OFF_ENV = "M4CODE_TOOLS_OFF";
/** `main`, `subagent` or `readonly_worker`. Missing means `main`. */
export const PROFILE_ENV = "M4CODE_MCP_PROFILE";
export const SECRET_ENV = "M4CODE_BRIDGE_SECRET";
export const WORKSPACE_ENV = "M4CODE_WORKSPACE";
export const TARGETS_ENV = "M4CODE_SUBAGENT_TARGETS";
export { CONFIG_ENV };

const MAX_IN_FLIGHT = 8;
/** How often the server reads the host's pushed config file, in milliseconds. */
const CONFIG_POLL_MS = 500;

export interface Launch {
  readonly record: string;
  readonly data: string;
  readonly off: readonly string[];
  readonly profile: McpProfile;
  /** The workspace at the start, as the JSON it came in; null when the launch gave none. */
  readonly workspace: string | null;
  /** Agents this session may start subagents on; null when the launch did not say, which means any. */
  readonly targets: readonly string[] | null;
  /** The file the host writes live config updates to; null when the launch env is the whole config. */
  readonly configFile: string | null;
  /** Carries a call to the host and waits for its answer. */
  readonly ask: (tool: string, args: unknown, signal: AbortSignal) => Promise<Answer>;
}

const reply = (words: string, isError: boolean) => ({ content: [{ type: "text", text: words }], isError });

const sessionId = (value: unknown): string | null => {
  const id = typeof value === "string" ? value.trim() : "";
  return /^[A-Za-z0-9_-]{1,64}$/.test(id) ? id : null;
};

/** `link_session` and `unlink_session`: the host checks that the other session exists. */
function link(args: unknown, launch: Launch, verb: "link" | "unlink") {
  const id = sessionId(at(args, "id"));
  if (id === null) return reply("id must be a session id from search_sessions", true);
  if (launch.record === "") return reply("not running inside m4code", true);
  if (id === launch.record) return reply("that is this session itself", true);
  try {
    writeAttachment(launch.data, launch.record, { [verb]: id });
  } catch (error) {
    return reply(`could not ${verb}: ${messageOf(error)}`, true);
  }
  return reply(verb === "link" ? "Linked." : "Unlinked.", false);
}

function here(context: string) {
  let value: unknown;
  try {
    value = JSON.parse(context);
  } catch {
    value = null;
  }
  const cwd = text(at(value, "working_directory"));
  if (cwd === null) return reply("The workspace has no working directory.", true);
  return reply(JSON.stringify(workspace(cwd, text(at(value, "project_root")))), false);
}

/** The tools a session's server lists. */
export function listedTools(off: readonly string[], profile: McpProfile, targets: readonly string[], hasWorkspace: boolean): Tool[] {
  const listed = allTools(targets).filter((tool) => isAvailable(off, profile, tool.name, targets.length > 0));
  return hasWorkspace ? [...listed, WORKSPACE] : listed;
}

/** Answers `lines` until they end, then waits for the calls still out. */
export async function serve(lines: AsyncIterable<string>, write: (line: string) => void, launch: Launch): Promise<void> {
  const { profile } = launch;
  // Live config: the launch env starts it, and the host's pushed config file updates it while the session runs.
  let targets = launch.targets ?? HARNESSES;
  let off = launch.off;
  const computeTools = () => {
    const available = (tool: string) => isAvailable(off, profile, tool, targets.length > 0);
    return { available, listed: listedTools(off, profile, targets, launch.workspace !== null) };
  };
  let { available, listed: tools } = computeTools();
  const instructions = sessionInstructions(off, profile, targets.length > 0, launch.workspace);
  const answeredByHost = new Set(
    [...UNASKED_TOOLS, ...CHECK_TOOLS].filter((tool) => !(OWN_TOOLS as readonly string[]).includes(tool)),
  );
  // Each call out to the host, by its JSON-RPC id, so that the client cancelling one stops only that one.
  const calls = new Map<string, AbortController>();
  const running = new Set<Promise<void>>();
  let closing = false;
  const send = (body: object) => write(JSON.stringify({ jsonrpc: "2.0", ...body }));

  // Poll the host's config file for live updates to targets and off; send list_changed when what we list changes.
  const configPoll = launch.configFile === null ? null : new AbortController();
  if (configPoll !== null && launch.configFile !== null) {
    const file = launch.configFile;
    const signal = configPoll.signal;
    void (async () => {
      while (!signal.aborted) {
        await new Promise<void>((done) => {
          const timer = setTimeout(done, CONFIG_POLL_MS);
          signal.addEventListener("abort", () => {
            clearTimeout(timer);
            done();
          });
        });
        if (signal.aborted) break;
        const config = await readConfig(file);
        if (config === null) continue;
        const targetsChanged =
          config.targets.length !== targets.length || config.targets.some((t, i) => t !== targets[i]);
        const offChanged = config.off.length !== off.length || config.off.some((t, i) => t !== off[i]);
        if (!targetsChanged && !offChanged) continue;
        targets = [...config.targets];
        off = [...config.off];
        const next = computeTools();
        const listedChanged =
          next.listed.length !== tools.length ||
          next.listed.some((tool, i) => tool.name !== tools[i]?.name || tool !== tools[i]);
        available = next.available;
        tools = next.listed;
        if (listedChanged) send({ method: "notifications/tools/list_changed" });
      }
    })();
  }

  const forward = (id: unknown, tool: string, args: unknown) => {
    // Counted by the work still running: a cancelled call holds its place until it has let go.
    if (running.size >= MAX_IN_FLIGHT) {
      send({ id, result: reply("Too many concurrent m4code tool requests in flight; wait for one to finish.", true) });
      return;
    }
    const call = new AbortController();
    const key = JSON.stringify(id);
    calls.set(key, call);
    const done: Promise<void> = launch
      .ask(tool, args, call.signal)
      .catch((error: unknown) => ({ ok: false, text: messageOf(error) }))
      .then((answer) => {
        calls.delete(key);
        running.delete(done);
        // The client gave up on a cancelled call: it reads no answer.
        if (!call.signal.aborted || closing) send({ id, result: reply(answer.text, !answer.ok) });
      });
    running.add(done);
  };

  const answer = (method: string, id: unknown, params: unknown) => {
    if (method === "initialize") {
      const protocolVersion = text(at(params, "protocolVersion")) ?? "2025-06-18";
      return send({
        id,
        result: { protocolVersion, capabilities: { tools: { listChanged: true } }, serverInfo: { name: "m4code", version: VERSION }, instructions },
      });
    }
    if (method === "ping") return send({ id, result: {} });
    if (method === "tools/list") return send({ id, result: { tools } });
    if (method !== "tools/call") return send({ id, error: { code: -32601, message: "method not found" } });
    const name = at(params, "name");
    const args = at(params, "arguments") ?? null;
    if (typeof name !== "string" || !available(name)) return send({ id, result: reply("unknown tool", true) });
    if (name === "delegate" && !targets.includes(text(at(args, "harness")) ?? "")) {
      return send({ id, result: reply("Choose an enabled subagent adapter from the tool schema.", true) });
    }
    if (answeredByHost.has(name)) return forward(id, name, args);
    if (name === WORKSPACE_TOOL && launch.workspace !== null) return send({ id, result: here(launch.workspace) });
    if (name === "link_session") return send({ id, result: link(args, launch, "link") });
    if (name === "unlink_session") return send({ id, result: link(args, launch, "unlink") });
    return send({ id, result: reply("unknown tool", true) });
  };

  for await (const line of lines) {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isObject(message)) continue;
    const method = message["method"];
    if (method === "notifications/cancelled") {
      calls.get(JSON.stringify(at(message["params"], "requestId")))?.abort();
    }
    // Notifications (no id) and responses (no method) need no answer.
    if (!Object.hasOwn(message, "id") || typeof method !== "string") continue;
    answer(method, message["id"], message["params"]);
  }
  closing = true;
  configPoll?.abort();
  for (const call of calls.values()) call.abort();
  await Promise.all(running);
}

/** The helper process: serves its own session from stdin until that closes. */
export async function runMcp(): Promise<number> {
  const env = process.env;
  const record = env[RECORD_ENV] ?? "";
  const secret = env[SECRET_ENV] || undefined;
  const data = dataDir();
  const list = (words: string) =>
    words
      .split(",")
      .map((word) => word.trim())
      .filter((word) => word !== "");
  const targets = env[TARGETS_ENV];
  // A client that stopped reading has ended the session; its input closes too.
  process.stdout.on("error", () => undefined);
  await serve(createInterface({ input: process.stdin, crlfDelay: Infinity }), (line) => void process.stdout.write(`${line}\n`), {
    record,
    data,
    off: list(env[TOOLS_OFF_ENV] ?? ""),
    profile: parseProfile(env[PROFILE_ENV]),
    workspace: env[WORKSPACE_ENV] ?? null,
    targets: targets === undefined ? null : list(targets),
    configFile: env[CONFIG_ENV] ?? null,
    ask: (tool, args, signal) => askHost(data, `code:${record}`, tool, args, signal, (SECRET_TOOLS as readonly string[]).includes(tool) ? SECRET_PATIENCE_MS : undefined, secret),
  });
  return 0;
}
