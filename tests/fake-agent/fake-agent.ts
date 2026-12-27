// Scripted ACP agent for tests: a port of the reference fake agent that `tests/fake-agent/parity.test.ts` keeps the
// Rust binary's output equal to.
//
// Speaks newline-delimited JSON-RPC 2.0 on stdin/stdout and plays a fixed cast of behaviours selected by keywords in
// the prompt text. Never shipped. Runs on plain `node`: erasable TypeScript only, no dependencies.

import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable } from "node:stream";

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Obj = { [key: string]: Json };

/** serde_json with `preserve_order`: compact, keys in the order they were written or read. */
const encode = (value: Json): string => JSON.stringify(value);

const isObj = (value: unknown): value is Obj => value !== null && typeof value === "object" && !Array.isArray(value);
/** `Value::get`: `undefined` when the value is no object or has no such key. */
const get = (value: unknown, key: string): Json | undefined =>
  isObj(value) && Object.hasOwn(value, key) ? value[key] : undefined;
const str = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
const strField = (params: unknown, key: string): string => str(get(params, key)) ?? "";

// ---- stdin --------------------------------------------------------------------------------------------------------

const queue: Obj[] = [];
let ended = false;
let wake: (() => void) | undefined;

/**
 * `BufRead::lines`: split on `\n` alone (`readline` would also split on U+2028, which JSON leaves unescaped), and stop
 * at the first line that is not UTF-8.
 */
function onLines(stream: Readable, line: (text: string) => void, end: () => void): void {
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let rest: Buffer = Buffer.alloc(0);
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    end();
  };
  const emit = (bytes: Buffer) => {
    let text: string;
    try {
      text = decoder.decode(bytes);
    } catch {
      return stop();
    }
    line(text.endsWith("\r") ? text.slice(0, -1) : text);
  };
  stream.on("data", (chunk: Buffer) => {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let at = rest.indexOf(10); at >= 0 && !stopped; at = rest.indexOf(10)) {
      emit(rest.subarray(0, at));
      rest = rest.subarray(at + 1);
    }
  });
  stream.on("end", () => {
    if (!stopped && rest.length > 0) emit(rest);
    stop();
  });
  stream.on("error", stop);
}

onLines(process.stdin, (raw) => {
  let value: unknown;
  try {
    value = JSON.parse(raw.trim());
  } catch {
    return;
  }
  if (!isObj(value)) return;
  queue.push(value);
  wake?.();
}, () => {
  ended = true;
  wake?.();
});

/** The next line, waiting for one; `undefined` once stdin has closed and nothing is queued. */
async function receive(): Promise<Obj | undefined> {
  while (queue.length === 0 && !ended) {
    await new Promise<void>((resolve) => {
      wake = resolve;
    });
    wake = undefined;
  }
  return queue.shift();
}

// ---- stdout -------------------------------------------------------------------------------------------------------

process.stdout.on("error", () => {});

/** Written synchronously, so a `crash` or an exit never loses what was said before it. A closed pipe is ignored. */
function send(message: Json): void {
  let buffer: Uint8Array = Buffer.from(`${encode(message)}\n`);
  while (buffer.length > 0) {
    try {
      buffer = buffer.subarray(writeSync(1, buffer));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EAGAIN") return;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1);
    }
  }
}

const result = (id: Json, value: Json) => send({ jsonrpc: "2.0", id, result: value });
const failure = (id: Json, error: Json) => send({ jsonrpc: "2.0", id, error });
const sendUpdate = (sessionId: string, update: Json) =>
  send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } });
const sendChunk = (sessionId: string, role: string, text: string) =>
  sendUpdate(sessionId, {
    sessionUpdate: role === "user" ? "user_message_chunk" : "agent_message_chunk",
    content: { type: "text", text },
  });

// ---- shapes -------------------------------------------------------------------------------------------------------

function configOptions(configs: Map<string, string>): Json {
  return [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: configs.get("model") ?? "fake-default",
      options: [
        { value: "fake-default", name: "Fake Default" },
        { value: "fake-fast", name: "Fake Fast" },
      ],
    },
    {
      id: "effort",
      name: "Effort",
      category: "thought_level",
      type: "select",
      currentValue: configs.get("effort") ?? "medium",
      options: [
        { value: "low", name: "Low" },
        { value: "medium", name: "Medium" },
        { value: "high", name: "High" },
      ],
    },
  ];
}

const modes = (current: string): Json => ({
  currentModeId: current,
  availableModes: [
    { id: "default", name: "Default" },
    { id: "acceptEdits", name: "Accept edits" },
    { id: "auto", name: "Auto" },
    { id: "read-only", name: "Read only" },
    { id: "bypassPermissions", name: "Bypass permissions" },
    { id: "plan", name: "Plan" },
  ],
});

/** `str::lines`: split on `\n`, dropping a trailing `\r` and the empty piece after a final newline. */
function lines(text: string): string[] {
  const all = text.split("\n");
  if (all.at(-1) === "") all.pop();
  return all.map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
}

/** An architecture map for the prompt m4code's Architecture pane sends: one component per outline unit, at most eight. */
function architectureReply(prompt: string): string {
  const at = prompt.indexOf("\nOutline:");
  const outline = at < 0 ? "" : prompt.slice(at + "\nOutline:".length);
  const units: [number, string][] = [];
  for (const line of lines(outline).slice(1)) {
    if (!line.startsWith("- ")) break;
    const rest = line.slice(2);
    const paren = rest.indexOf(" (");
    const count = paren < 0 ? "" : rest.slice(paren + 2).split(" ")[0];
    const unit = rest.split(/[ :]/)[0];
    if (unit !== "") units.push([/^\+?\d+$/.test(count) ? Number(count) : 1, unit]);
  }
  units.sort((a, b) => b[0] - a[0]);
  const components = units.slice(0, 8).map(([, unit]) => {
    const last = unit.replace(/\/+$/, "").split("/").at(-1) ?? unit;
    const name = last.split(/[_\-.]/).filter((word) => word !== "").map((word) => {
      const first = String.fromCodePoint(word.codePointAt(0)!);
      return first.toUpperCase() + word.slice(first.length);
    }).join(" ");
    return { id: last, name, purpose: `Everything in ${unit}.`, members: [unit] };
  });
  return encode({ components });
}

function promptText(prompt: unknown): string {
  if (typeof prompt === "string") return prompt;
  if (!Array.isArray(prompt)) return "";
  return prompt.map((block) => (str(get(block, "type")) === "text" ? strField(block, "text") : "")).join("");
}

// ---- state --------------------------------------------------------------------------------------------------------

type Session = {
  cwd: string;
  /** The MCP servers the client gave at `session/new`, `load` or `resume`, which an `mcp` prompt calls. */
  mcpServers: Json[];
  mode: string;
  configs: Map<string, string>;
  history: [string, string][];
};

type Turn = { kind: "done"; reply: string } | { kind: "cancelled" } | { kind: "failed"; error: Json };
const done = (reply: string): Turn => ({ kind: "done", reply });
const cancelledTurn: Turn = { kind: "cancelled" };

const stateDir = process.env.FAKE_AGENT_STATE || join(tmpdir(), "m4code-fake-agent");
try {
  mkdirSync(stateDir, { recursive: true });
} catch {
  // As the reference: a state folder that cannot be made only loses history.
}

const sessions = new Map<string, Session>();
const cancelled = new Set<string>();
let sessionCounter = 0;
let requestCounter = 999;

const defaultConfigs = () => new Map([["model", "fake-default"], ["effort", "medium"]]);

function session(id: string): Session {
  let state = sessions.get(id);
  if (!state) {
    state = { cwd: ".", mcpServers: [], mode: "default", configs: defaultConfigs(), history: [] };
    sessions.set(id, state);
  }
  return state;
}

const historyPath = (id: string) => join(stateDir, `${id}.json`);

function readHistory(id: string): [string, string][] {
  let entries: unknown;
  try {
    entries = JSON.parse(readFileSync(historyPath(id), "utf8"));
  } catch {
    return [];
  }
  if (!Array.isArray(entries)) return [];
  const history: [string, string][] = [];
  for (const entry of entries) {
    const role = str(get(entry, "role"));
    const text = str(get(entry, "text"));
    if (role !== undefined && text !== undefined) history.push([role, text]);
  }
  return history;
}

function appendHistory(id: string, role: string, text: string): void {
  const state = session(id);
  state.history.push([role, text]);
  try {
    writeFileSync(historyPath(id), encode(state.history.map(([role, text]) => ({ role, text }))));
  } catch {
    // Ignored, as the reference does.
  }
}

function logPrompt(id: string, text: string): void {
  try {
    appendFileSync(join(stateDir, "prompts.jsonl"), `${encode({ session: id, process: process.pid, prompt: text })}\n`);
  } catch {
    // Ignored, as the reference does.
  }
}

function logSteer(id: string, text: string): void {
  try {
    appendFileSync(join(stateDir, "steers.jsonl"), `${encode({ session: id, process: process.pid, prompt: text })}\n`);
  } catch {
    // Ignored, as the reference does.
  }
}

function sessionMeta(id: string): { modes: Json; configOptions: Json } {
  const state = sessions.get(id);
  return { modes: modes(state?.mode ?? "default"), configOptions: configOptions(state?.configs ?? defaultConfigs()) };
}

const mcpServers = (params: unknown): Json[] => {
  const servers = get(params, "mcpServers");
  return Array.isArray(servers) ? servers : [];
};

// ---- requests -----------------------------------------------------------------------------------------------------

async function dispatch(message: Obj): Promise<void> {
  const method = str(get(message, "method"));
  const id = get(message, "id") ?? null;
  const params = get(message, "params") ?? null;
  if (method === undefined) return;
  if (id !== null) await handleRequest(id, method, params);
  else if (method === "session/cancel") cancelled.add(strField(params, "sessionId"));
}

/** Serve whatever is already queued, without waiting for more. */
async function pump(): Promise<void> {
  for (let next = queue.shift(); next; next = queue.shift()) await dispatch(next);
}

async function handleRequest(id: Json, method: string, params: Json): Promise<void> {
  switch (method) {
    case "initialize":
      return result(id, {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { resume: {} },
          promptCapabilities: { image: true },
        },
        authMethods: [],
      });
    case "session/new":
      return sessionNew(id, params);
    case "session/load":
      return sessionReopen(id, params, true);
    case "session/resume":
      return sessionReopen(id, params, false);
    case "session/set_mode":
      return sessionSetMode(id, params);
    case "session/set_config_option":
      return sessionSetConfigOption(id, params);
    case "session/prompt":
      return sessionPrompt(id, params);
    case "_session/steering": {
      const sessionId = strField(params, "sessionId");
      const text = promptText(get(params, "prompt"));
      result(id, { outcome: "injected" });
      logSteer(sessionId, text);
      sendChunk(sessionId, "user", text);
      return;
    }
    default:
      return result(id, {});
  }
}

function sessionNew(id: Json, params: Json): void {
  sessionCounter += 1;
  const sessionId = `fake-${sessionCounter}`;
  const state = session(sessionId);
  const cwd = strField(params, "cwd");
  if (cwd !== "") state.cwd = cwd;
  state.mcpServers = mcpServers(params);
  sendUpdate(sessionId, {
    sessionUpdate: "available_commands_update",
    availableCommands: [{ name: "compact", description: "Compact context" }],
  });
  result(id, { sessionId, ...sessionMeta(sessionId) });
}

/** `session/load` replays the stored conversation; `session/resume` only picks it up. */
function sessionReopen(id: Json, params: Json, replay: boolean): void {
  const sessionId = strField(params, "sessionId");
  const history = readHistory(sessionId);
  const state = session(sessionId);
  const cwd = strField(params, "cwd");
  if (cwd !== "") state.cwd = cwd;
  state.mcpServers = mcpServers(params);
  if (state.history.length === 0) state.history = [...history];
  if (replay) for (const [role, text] of history) sendChunk(sessionId, role, text);
  result(id, { sessionId, ...sessionMeta(sessionId) });
}

function sessionSetMode(id: Json, params: Json): void {
  const sessionId = strField(params, "sessionId");
  const modeId = strField(params, "modeId");
  session(sessionId).mode = modeId;
  result(id, {});
  sendUpdate(sessionId, { sessionUpdate: "current_mode_update", currentModeId: modeId });
}

function sessionSetConfigOption(id: Json, params: Json): void {
  const sessionId = strField(params, "sessionId");
  const configId = strField(params, "configId");
  const raw = get(params, "value") ?? null;
  const value = typeof raw === "string" ? raw : raw === null ? "" : encode(raw);
  const state = session(sessionId);
  // Like the real harnesses, a new model starts at its own thinking level.
  if (configId === "model") state.configs.delete("effort");
  if (configId !== "") state.configs.set(configId, value);
  result(id, { configOptions: sessionMeta(sessionId).configOptions });
}

async function sessionPrompt(id: Json, params: Json): Promise<void> {
  const sessionId = strField(params, "sessionId");
  const text = promptText(get(params, "prompt"));
  cancelled.delete(sessionId);
  session(sessionId);
  appendHistory(sessionId, "user", text);
  logPrompt(sessionId, text);

  const turn = await runTurn(sessionId, text, session(sessionId).cwd);
  if (turn.kind === "cancelled") return result(id, { stopReason: "cancelled" });
  if (turn.kind === "failed") return failure(id, turn.error);
  if (turn.reply !== "") appendHistory(sessionId, "agent", turn.reply);
  sendUpdate(sessionId, { sessionUpdate: "usage_update", used: 1200, size: 200000 });
  result(id, {
    stopReason: "end_turn",
    usage: { inputTokens: 1200, outputTokens: 40, cachedReadTokens: 800, cachedWriteTokens: 0, totalTokens: 1240 },
  });
}

function say(sessionId: string, reply: string): Turn {
  sendChunk(sessionId, "agent", reply);
  return done(reply);
}

function writeNotes(cwd: string, text: string): void {
  try {
    writeFileSync(join(cwd, "notes.txt"), text);
  } catch {
    // Ignored, as the reference does.
  }
}

async function runTurn(sessionId: string, text: string, cwd: string): Promise<Turn> {
  // The outline the Architecture pane sends opens its task line with this.
  if (text.startsWith("Prepare a short transfer brief for this session.")) {
    return say(sessionId, `HANDOFF: Verified transfer from ${sessionId}`);
  }
  if (text.includes("\nTask: divide ")) return say(sessionId, architectureReply(text));
  if (text.startsWith("mcp ")) return turnMcp(sessionId, text.slice(4).trim());
  if (text.includes("approve")) return turnApprove(sessionId, cwd);
  if (text.includes("question")) return turnQuestion(sessionId, text.includes("long"));
  if (text.includes("essay")) return turnEssay(sessionId);
  if (text.includes("article")) return turnArticle(sessionId);
  if (text.includes("noisy")) return turnNoisy(sessionId);
  if (text.includes("slow")) return turnSlow(sessionId);
  if (text.includes("limit")) {
    return { kind: "failed", error: { code: -32000, message: "You've hit your usage limit. Your limit resets at 5pm." } };
  }
  if (text.includes("crash")) process.exit(3);
  if (text === "github activity") {
    sendUpdate(sessionId, {
      sessionUpdate: "tool_call", toolCallId: "gh-create", title: "Open a pull request",
      kind: "execute", status: "in_progress", rawInput: { command: "gh pr create --fill" },
    });
    sendUpdate(sessionId, {
      sessionUpdate: "tool_call_update", toolCallId: "gh-create", status: "completed",
      rawOutput: { stdout: "https://github.com/example/project/pull/42\n" },
    });
    return say(sessionId, "Created the pull request.");
  }
  if (text.includes("steps")) {
    // A run of several steps in one turn: a thought, then two tool calls, so the client folds them together.
    sendUpdate(sessionId, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "looking around" } });
    for (const [toolCallId, command] of [["st1", "ls"], ["st2", "cat README.md"]]) {
      sendUpdate(sessionId, {
        sessionUpdate: "tool_call", toolCallId, title: `Run ${command}`,
        kind: "execute", status: "in_progress", rawInput: { command },
      });
      sendUpdate(sessionId, { sessionUpdate: "tool_call_update", toolCallId, status: "completed" });
    }
    return say(sessionId, "looked");
  }
  if (text.includes("think")) {
    sendUpdate(sessionId, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "considering..." } });
    return say(sessionId, "done thinking");
  }
  if (text.includes("tool")) {
    sendUpdate(sessionId, {
      sessionUpdate: "tool_call", toolCallId: "ls1", title: "Run ls",
      kind: "execute", status: "in_progress", rawInput: { command: "ls" },
    });
    sendUpdate(sessionId, {
      sessionUpdate: "tool_call_update", toolCallId: "ls1", status: "completed",
      content: [{ type: "content", content: { type: "text", text: "file1\nfile2" } }],
    });
    return say(sessionId, "listed");
  }
  if (text.includes("plan")) {
    sendUpdate(sessionId, {
      sessionUpdate: "plan",
      entries: [
        { content: "Read code", status: "completed", priority: "medium" },
        { content: "Write fix", status: "in_progress", priority: "medium" },
      ],
    });
    return say(sessionId, "planned");
  }
  if (text.includes("edit")) {
    writeNotes(cwd, "one\nTWO\nthree\n");
    return say(sessionId, "edited");
  }
  return say(sessionId, `ok: ${text}`);
}

/**
 * `mcp <tool> <json arguments>`: call one of the client's MCP tools the way a model would, show the call as a tool
 * call, and say what it answered.
 */
async function turnMcp(sessionId: string, call: string): Promise<Turn> {
  const space = call.indexOf(" ");
  const tool = space < 0 ? call : call.slice(0, space);
  let args: Json;
  try {
    args = JSON.parse(space < 0 ? "{}" : call.slice(space + 1).trim()) as Json;
  } catch {
    args = {};
  }
  const servers = sessions.get(sessionId)?.mcpServers ?? [];
  sendUpdate(sessionId, {
    sessionUpdate: "tool_call", toolCallId: "mcp1", title: `m4code: ${tool}`,
    kind: "other", status: "in_progress", rawInput: args,
  });
  const server = servers.find((server) => get(server, "name") === "m4code");
  const [status, text] = server === undefined
    ? ["failed", "no m4code MCP server was given"]
    : await callMcp(server, tool, args);
  sendUpdate(sessionId, {
    sessionUpdate: "tool_call_update", toolCallId: "mcp1", status,
    content: [{ type: "content", content: { type: "text", text } }],
  });
  return say(sessionId, status === "completed" ? `Called ${tool}.` : `${tool} failed: ${text}`);
}

async function turnApprove(sessionId: string, cwd: string): Promise<Turn> {
  const path = join(cwd, "notes.txt");
  sendUpdate(sessionId, {
    sessionUpdate: "tool_call", toolCallId: "t1", title: "Write notes.txt",
    kind: "edit", status: "pending", locations: [{ path }],
  });
  const requestId = ++requestCounter;
  send({
    jsonrpc: "2.0",
    id: requestId,
    method: "session/request_permission",
    params: {
      sessionId,
      toolCall: { toolCallId: "t1", title: "Write notes.txt", kind: "edit" },
      options: [
        { optionId: "allow", name: "Allow", kind: "allow_once" },
        { optionId: "reject", name: "Reject", kind: "reject_once" },
      ],
    },
  });
  const response = await awaitResponse(requestId, sessionId);
  if (!response) return cancelledTurn;
  const outcome = get(get(response, "result"), "outcome");
  if (get(outcome, "outcome") === "selected" && get(outcome, "optionId") === "allow") {
    writeNotes(cwd, "one\ntwo\n");
    sendUpdate(sessionId, {
      sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed",
      content: [{ type: "diff", path, oldText: null, newText: "one\ntwo\n" }],
    });
    return say(sessionId, "wrote it");
  }
  sendUpdate(sessionId, { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "failed" });
  return say(sessionId, "skipped");
}

/**
 * "Which colour?", or with `long` a long title over a form with enough described options to overflow the client's
 * question card.
 */
async function turnQuestion(sessionId: string, long: boolean): Promise<Turn> {
  const requestId = ++requestCounter;
  let message = "Which colour?";
  const properties: Obj = { colour: { type: "string", title: "Which colour?", enum: ["red", "blue"] } };
  if (long) {
    message = "Before I restyle the settings dialog, the sidebar and the composer chips, which accent colour " +
      "should the new theme use, and which finishes should its surfaces offer? The accent shows on " +
      "links, focus rings, the selected session, toggles, the send button and every progress bar, so " +
      "it needs to read well on both the light and the dark background, and stay distinct from the " +
      "red, amber and green that already mean error, warning and success.";
    const option = (value: string, title: string, description: string) => ({ const: value, title, description });
    properties.colour = {
      type: "string",
      title: "Which colour?",
      oneOf: [
        option("red", "Red", "Warm and loud; reads as an error in most themes."),
        option("blue", "Blue", "Calm and neutral; the safest default for links and focus rings."),
        option("green", "Green", "Success and confirmation; pairs well with blue."),
        option("amber", "Amber", "Warnings and pending states; hard to read on white."),
        option("violet", "Violet", "A distinctive accent that rarely clashes with status colours."),
        option("slate", "Slate", "A muted grey-blue for chrome and secondary text."),
      ],
    };
    properties.finish = {
      type: "array",
      title: "Which finishes?",
      items: {
        anyOf: [
          option("matte", "Matte", "No sheen."),
          option("gloss", "Gloss", "A bright, reflective coat."),
          option("satin", "Satin", "Somewhere in between."),
        ],
      },
    };
  }
  send({
    jsonrpc: "2.0",
    id: requestId,
    method: "elicitation/create",
    params: { sessionId, message, requestedSchema: { type: "object", properties, required: ["colour"] } },
  });
  const response = await awaitResponse(requestId, sessionId);
  if (!response) return cancelledTurn;
  const answer = get(response, "result");
  const colour = get(answer, "action") === "accept" ? str(get(get(answer, "content"), "colour")) : undefined;
  return say(sessionId, colour === undefined ? "no answer" : `you chose ${colour}`);
}

/**
 * The reference's `thread::sleep`: the same nominal wait, which the system rounds up to its own clock granularity (on
 * Windows both run over, this one by less for 25 ms). The turn of the loop after it lets lines that arrived meanwhile be
 * read before the caller pumps.
 */
async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
  await new Promise((resolve) => setImmediate(resolve));
}

/** A long reply, a few words at a time, as a model writes one. */
async function turnEssay(sessionId: string): Promise<Turn> {
  for (let part = 1; part <= 400; part++) {
    if (cancelled.has(sessionId)) return cancelledTurn;
    sendChunk(sessionId, "agent", `Sentence ${part} of a long reply — with some words. `);
    await sleep(25);
    await pump();
  }
  return done("");
}

/** A long reply shaped as agents write them: short paragraphs, emphasis, lists and code. */
async function turnArticle(sessionId: string): Promise<Turn> {
  for (let part = 1; part <= 400; part++) {
    if (cancelled.has(sessionId)) return cancelledTurn;
    const sentence = `Sentence ${part} of a long reply — with **some** words and \`code\`. `;
    const end = part % 40 === 20 ? "\n\n```ts\nconst answer = 42;\n```\n\n" : part % 40 === 0 ? "\n\n- one item\n- another item\n\n" : part % 5 === 0 ? "\n\n" : "";
    sendChunk(sessionId, "agent", sentence + end);
    await sleep(25);
    await pump();
  }
  sendChunk(sessionId, "agent", "The article ends here.");
  return done("");
}

/** A command that prints for ten seconds, as a build does, sent the way a harness streams a shell: each new piece. */
async function turnNoisy(sessionId: string): Promise<Turn> {
  sendUpdate(sessionId, {
    sessionUpdate: "tool_call", toolCallId: "noisy", title: "Run build", kind: "execute",
    status: "in_progress", rawInput: { command: "build" },
  });
  for (let line = 1; line <= 400; line++) {
    if (cancelled.has(sessionId)) return cancelledTurn;
    const data = `line ${line} ${"compiling ".repeat(50)}\n`;
    sendUpdate(sessionId, {
      sessionUpdate: "tool_call_update", toolCallId: "noisy", _meta: { terminal_output_delta: { data } },
    });
    await sleep(25);
    await pump();
  }
  sendUpdate(sessionId, { sessionUpdate: "tool_call_update", toolCallId: "noisy", status: "completed" });
  return say(sessionId, "built");
}

async function turnSlow(sessionId: string): Promise<Turn> {
  for (let n = 1; n <= 20; n++) {
    if (cancelled.has(sessionId)) return cancelledTurn;
    sendChunk(sessionId, "agent", `tick ${n} `);
    await sleep(150);
    await pump();
  }
  return cancelled.has(sessionId) ? cancelledTurn : done("");
}

/**
 * Wait for the client's response to `want`, servicing anything else that arrives meanwhile (cancel notifications,
 * mid-turn requests). `undefined` when the turn was cancelled or stdin closed.
 */
async function awaitResponse(want: number, sessionId: string): Promise<Obj | undefined> {
  for (;;) {
    if (cancelled.has(sessionId)) return undefined;
    const message = await receive();
    if (!message) return undefined;
    if (str(get(message, "method")) === undefined && get(message, "id") === want) return message;
    await dispatch(message);
  }
}

/** Start a stdio MCP server as an ACP client described it, call one tool, and return the text it answered. */
function callMcp(server: Json, tool: string, args: Json): Promise<["completed" | "failed", string]> {
  const command = str(get(server, "command"));
  if (command === undefined) return Promise.resolve(["failed", "the MCP server has no command"]);
  const list = (value: Json | undefined) => (Array.isArray(value) ? value : []);
  const env = { ...process.env };
  for (const pair of list(get(server, "env"))) {
    const name = str(get(pair, "name"));
    const value = str(get(pair, "value"));
    if (name !== undefined && value !== undefined) env[name] = value;
  }
  const argv = list(get(server, "args")).filter((arg): arg is string => typeof arg === "string");

  return new Promise((resolve) => {
    const could = (error: Error) => resolve(["failed", `could not start the MCP server: ${error.message}`]);
    let child;
    try {
      child = spawn(command, argv, { env, stdio: ["pipe", "pipe", "ignore"] });
    } catch (error) {
      return could(error as Error);
    }
    let answer: ["completed" | "failed", string] = ["failed", "the MCP server closed without answering"];
    const finish = () => {
      child.stdin.end();
      child.kill();
      resolve(answer);
    };
    child.on("error", could);
    child.stdin.on("error", () => {});
    let found = false;
    onLines(child.stdout, (line) => {
      let value: unknown;
      try {
        value = JSON.parse(line);
      } catch {
        return;
      }
      if (found || get(value, "id") !== 2) return;
      found = true;
      const outcome = get(value, "result");
      const content = get(outcome, "content");
      const text = str(get(Array.isArray(content) ? content[0] : undefined, "text")) ?? encode(value as Json);
      const failed = get(outcome, "isError") === true || get(value, "error") !== undefined;
      answer = [failed ? "failed" : "completed", text];
      finish();
    }, () => {
      if (!found) finish();
    });
    const requests: Json[] = [
      {
        jsonrpc: "2.0", id: 1, method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake-agent", version: "1" } },
      },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: tool, arguments: args } },
    ];
    for (const request of requests) {
      child.stdin.write(`${encode(request)}\n`);
    }
  });
}

for (let message = await receive(); message; message = await receive()) await dispatch(message);
process.exit(0);
