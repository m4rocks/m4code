/**
 * How the MCP helper and the host talk. The helper is a separate process, so the two go through files in the data folder:
 * the helper writes `bridge/req/<id>.json` and waits for `bridge/res/<id>.json`, which the host writes. Session links go
 * the other way round, as lines in `attach/` that the host picks up.
 */
import { timingSafeEqual } from "node:crypto";
import { readdir, readFile, stat, unlink } from "node:fs/promises";
import { join } from "node:path";

import { messageOf } from "../base/errors.ts";
import { at, text } from "../base/json.ts";
import { v7 } from "../base/uuid.ts";
import { safeFileStem, writeAtomic } from "../datadir.ts";
import { SECRET_TOOLS } from "./tool-names.ts";

/** How long a request stays valid: the helper gives up after this, and the host ignores older ones. */
export const PATIENCE_MS = 300_000;
/** The same for `SECRET_TOOLS`: the user may have to go and find a key, and what they allowed may be a long install. */
export const SECRET_PATIENCE_MS = 600_000;
const TICK_MS = 200;

/** Filed when the helper stops waiting for an `ask_user` answer (`args.id` names that request): the host keeps the
 * question open, and the answer reaches the session as the user's message instead. */
export const DETACH_ASK = "ask_user_detach";
/** Filed when its client gives up on a call the host already has (`args.id` names it), for work that would otherwise go on
 * with nobody to read it. */
export const CANCEL = "cancel_request";
/** Tools that reach other sessions, which may wait for the user's OK first. */
export const GATED_TOOLS: ReadonlySet<string> = new Set([
  "start_code_session",
  "send_session_message",
  "set_model",
  "set_session_device",
  "close_session",
]);
/** What the model reads when `ask_user` stopped waiting before the user answered. */
export const DETACHED_ASK =
  "The user hasn't answered yet. The question stays open in m4code, and their answer will reach you as their next message. Don't ask again; end your turn or go on with work that doesn't need the answer.";

export interface BridgeRequest {
  readonly id: string;
  /** `code:<session id>`. */
  readonly from: string;
  /** Per-session secret issued at launch to authenticate the helper's `from` claim. */
  readonly secret?: string;
  readonly tool: string;
  readonly args: unknown;
  /** When the helper filed the request, before the host polls for it. */
  readonly createdAt?: number;
  /** Unix seconds after which nobody is waiting for the answer. */
  readonly deadline: number;
}

const bridgeSecrets = new Map<string, string>();

/** Registers a per-session secret issued when launching an MCP helper. */
export function registerBridgeSecret(sessionId: string, secret: string): void {
  bridgeSecrets.set(sessionId, secret);
}

/** Verifies the helper's secret. Every session that runs was issued one, and a request naming any other is made up: anything
 * that may write a request could otherwise speak for a session that is allowed more. `standIn`: the host runs a scripted agent in
 * place of every real one, for tests and demos, and issues none. */
export function verifyBridgeSecret(sessionId: string, provided: string | undefined, standIn = false): boolean {
  const expected = bridgeSecrets.get(sessionId);
  if (expected === undefined) return standIn;
  if (typeof provided !== "string" || provided.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(expected, "utf8"), Buffer.from(provided, "utf8"));
}

export interface Answer {
  readonly ok: boolean;
  readonly text: string;
}

const file = (data: string, kind: "req" | "res", id: string) => join(data, "bridge", kind, `${safeFileStem(id)}.json`);

const sleep = (ms: number, signal: AbortSignal | undefined) =>
  new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done);
  });

const parsed = (raw: string): unknown => {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
};

function fileRequest(
  data: string,
  from: string,
  tool: string,
  args: unknown,
  patienceMs: number,
  secret?: string,
): BridgeRequest {
  const createdAt = Date.now();
  const request: BridgeRequest = {
    id: v7(),
    from,
    ...(secret !== undefined && secret !== "" ? { secret } : {}),
    tool,
    args,
    createdAt,
    deadline: Math.floor((createdAt + patienceMs) / 1000),
  };
  writeAtomic(file(data, "req", request.id), JSON.stringify(request));
  return request;
}

/** Helper side: files a request and waits for the host's answer. Aborting `signal` takes the request back. */
export async function askHost(
  data: string,
  from: string,
  tool: string,
  args: unknown,
  signal?: AbortSignal,
  patienceMs = PATIENCE_MS,
  secret?: string,
): Promise<Answer> {
  let id: string;
  try {
    ({ id } = fileRequest(data, from, tool, args, patienceMs, secret));
  } catch (error) {
    return { ok: false, text: `could not reach m4code: ${messageOf(error)}` };
  }
  // Takes the request back, or, once the host has it, says that nobody waits for it any more. A question it already shows
  // stays open, and its answer then comes as a message; a command it runs is stopped.
  const giveUp = async () => {
    // A check that runs, a card asking for a password or key and a question whether to do something must not go on for a caller that is gone.
    const word = tool === "ask_user" ? DETACH_ASK : tool === "run_check" || (SECRET_TOOLS as readonly string[]).includes(tool) || GATED_TOOLS.has(tool) ? CANCEL : null;
    const takenBack = await unlink(file(data, "req", id)).then(
      () => true,
      () => false,
    );
    if (takenBack || word === null) return;
    try {
      fileRequest(data, from, word, { id }, PATIENCE_MS, secret);
    } catch {
      // The data folder is gone, and the host with it.
    }
  };
  const until = Date.now() + patienceMs;
  const answered = file(data, "res", id);
  while (Date.now() < until) {
    if (signal?.aborted) {
      await giveUp();
      return { ok: false, text: "m4code closed the session." };
    }
    await sleep(TICK_MS, signal);
    const raw = await readFile(answered, "utf8").catch(() => null);
    if (raw === null) continue;
    await unlink(answered).catch(() => undefined);
    const reply = parsed(raw);
    const words = text(at(reply, "text"));
    return words === null
      ? { ok: false, text: "m4code's answer could not be read." }
      : { ok: at(reply, "ok") === true, text: words };
  }
  await giveUp();
  return { ok: false, text: tool === "ask_user" ? DETACHED_ASK : "m4code got no answer from the user in time." };
}

function requestIn(raw: string): BridgeRequest | null {
  const value = parsed(raw);
  const [id, from, tool, deadline] = [
    text(at(value, "id")),
    text(at(value, "from")),
    text(at(value, "tool")),
    at(value, "deadline"),
  ];
  if (id === null || from === null || tool === null || typeof deadline !== "number") return null;
  const createdAt = at(value, "createdAt");
  const secret = text(at(value, "secret"));
  return {
    id,
    from,
    ...(secret !== null ? { secret } : {}),
    tool,
    args: at(value, "args") ?? null,
    deadline,
    ...(typeof createdAt === "number" ? { createdAt } : {}),
  };
}

/** Answers nobody collected (the asker gave up or died) are deleted after a while. */
async function pruneAnswers(data: string): Promise<void> {
  const folder = join(data, "bridge", "res");
  for (const name of await readdir(folder).catch(() => [] as string[])) {
    const path = join(folder, name);
    const changed = await stat(path).then(
      (found) => found.mtimeMs,
      () => null,
    );
    if (changed !== null && Date.now() - changed > 2 * PATIENCE_MS) await unlink(path).catch(() => undefined);
  }
}

/** Host side: every request filed since the last call. Files are consumed; expired and unreadable ones are dropped. */
export async function takeRequests(data: string): Promise<BridgeRequest[]> {
  await pruneAnswers(data);
  const folder = join(data, "bridge", "req");
  const taken: BridgeRequest[] = [];
  for (const name of await readdir(folder).catch(() => [] as string[])) {
    if (!name.endsWith(".json")) continue;
    const path = join(folder, name);
    const raw = await readFile(path, "utf8").catch(() => null);
    if (raw === null) continue;
    // Whoever deletes the file has the request: one its helper took back meanwhile is not run.
    const mine = await unlink(path).then(
      () => true,
      () => false,
    );
    if (!mine) continue;
    const request = requestIn(raw);
    if (request !== null && request.deadline * 1000 > Date.now()) taken.push(request);
  }
  return taken.sort((a, b) => a.deadline - b.deadline);
}

/** Host side: answer a request. `ok: false` makes the tool report an error to the model. */
export function answerRequest(data: string, id: string, answer: Answer): void {
  writeAtomic(file(data, "res", id), JSON.stringify(answer));
}

/** One line for the host to pick up. Each gets its own file, written whole, so the host never reads half of one. */
export function writeAttachment(data: string, record: string, line: object): void {
  writeAtomic(join(data, "attach", `${safeFileStem(record)}.${v7()}.jsonl`), `${JSON.stringify(line)}\n`);
}
