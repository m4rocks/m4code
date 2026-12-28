/**
 * Codex's 5-hour and 7-day limits: asked of `codex app-server`, or else read from the session logs Codex writes under
 * `$CODEX_HOME/sessions` (default `~/.codex`). Each turn Codex logs a `token_count` event carrying its current
 * `rate_limits`; the newest one is the reading. Read-only, no tokens. The log format is Codex's own and undocumented,
 * so anything that doesn't parse is skipped and the sidebar keeps its last reading.
 */
import { open, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { extname, join } from "node:path";

import { Effect, Option, type Scope } from "effect";

import { type Failure, failure } from "../../base/errors.ts";
import { at, integer, isObject, text } from "../../base/json.ts";
import { VERSION } from "../../base/version.ts";
import { dataDir } from "../../datadir.ts";
import type { RateLimit, UsageLimits } from "../../store/limits.ts";
import { now } from "../../store/store.ts";
import { launch } from "../acp/connection.ts";
import { type RequestError, looksLikeAuthError } from "../acp/errors.ts";
import { parseRfc3339 } from "../limits/rfc3339.ts";
import { agentEnv, find } from "../subagents.ts";

/** How often a reading is asked for. */
export const REFRESH_EVERY_MS = 300_000;
const PROBE_LIMIT = "15 seconds";

/** Codex files a log under the day its session started, so a session still running from yesterday writes into
 * yesterday's folder. Looking at the last few days finds it. */
const DAYS_TO_LOOK_AT = 3;
/** Logs tried, newest first, before giving up: a session that hasn't finished a turn yet has no reading. Kept small
 * because a try reads up to 768 KiB, and a sign-in by API key never logs a reading. */
const LOGS_TO_TRY = 3;
const TAIL_BYTES = 768 * 1024;
const WHOLE_BYTES = 896 * 1024;

const codexHome = (): string => process.env["CODEX_HOME"] || join(homedir(), ".codex");

const share = (percent: number): number => Math.fround(Math.min(Math.max(percent / 100, 0), 1));

/** Codex names its windows only by their length. */
function withWindow(usage: UsageLimits, minutes: number | null, limit: RateLimit): UsageLimits {
  if (minutes === 300) return { ...usage, five_hour: limit };
  return minutes === 10080 ? { ...usage, seven_day: limit } : usage;
}

const NONE: UsageLimits = { five_hour: null, seven_day: null };
const anyWindow = (usage: UsageLimits): UsageLimits | null => (usage.five_hour === null && usage.seven_day === null ? null : usage);

const percentage = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);

/** The account's plan limit is the `codex` bucket; a snapshot that names none is taken to be it. */
const isPlanBucket = (snapshot: unknown, id: "limitId" | "limit_id"): boolean => {
  const named = text(at(snapshot, id));
  return isObject(snapshot) && (named === null || named === "codex");
};

/** Parses the result of `account/rateLimits/read`. */
export function parseRpcResponse(result: unknown, seenAt: number): UsageLimits | null {
  const snapshot = [at(result, "rateLimits"), at(result, "rateLimitsByLimitId", "codex")].find((found) => isPlanBucket(found, "limitId"));
  if (snapshot === undefined) return null;
  let usage = NONE;
  for (const [key, fallback] of [["primary", 300], ["secondary", 10080]] as const) {
    const window = at(snapshot, key);
    const used = percentage(at(window, "usedPercent"));
    if (used === null) continue;
    const resets = integer(at(window, "resetsAt"));
    usage = withWindow(usage, integer(at(window, "windowDurationMins")) ?? fallback, {
      utilization: share(used),
      resets_at: resets !== null && resets > 0 ? resets : null,
      seen_at: seenAt,
    });
  }
  return anyWindow(usage);
}

function parseLine(line: string): UsageLimits | null {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return null;
  }
  const limits = at(value, "payload", "rate_limits");
  if (at(value, "payload", "type") !== "token_count" || !isPlanBucket(limits, "limit_id")) return null;
  const seenAt = parseRfc3339(at(value, "timestamp"));
  if (seenAt === null) return null;
  let usage = NONE;
  for (const window of [at(limits, "primary"), at(limits, "secondary")]) {
    const minutes = integer(at(window, "window_minutes"));
    if (minutes === null) continue;
    const used = percentage(at(window, "used_percent"));
    usage = withWindow(usage, minutes, {
      utilization: used === null ? null : share(used),
      resets_at: integer(at(window, "resets_at")),
      seen_at: seenAt,
    });
  }
  return anyWindow(usage);
}

/** The end of a potentially large log: all of a small one. */
async function readTail(path: string): Promise<string> {
  const file = await open(path, "r");
  try {
    const length = (await file.stat()).size;
    const whole = length <= WHOLE_BYTES;
    const buffer = Buffer.alloc(whole ? length : TAIL_BYTES);
    // A read can come up short; the rest of the buffer would read as NUL bytes and break the line it lands in.
    const { bytesRead } = await file.read(buffer, 0, buffer.length, length - buffer.length);
    const content = buffer.subarray(0, bytesRead).toString("utf8");
    // The first line of a tail is cut in half.
    if (whole) return content;
    const newline = content.indexOf("\n");
    return newline < 0 ? "" : content.slice(newline + 1);
  } finally {
    await file.close();
  }
}

async function readLog(path: string): Promise<UsageLimits | null> {
  const lines = (await readTail(path)).split("\n");
  for (let index = lines.length - 1; index >= 0; index--) {
    const line = lines[index]!;
    const found = line.includes('"rate_limits"') ? parseLine(line) : null;
    if (found !== null) return found;
  }
  return null;
}

/** A rollout log, with its write time and size: either changes when Codex writes to it. */
interface Log {
  readonly path: string;
  readonly modified: number;
  readonly length: number;
}

/** Folder names are zero-padded numbers, so sorting by name sorts by date. */
async function foldersNewestFirst(dir: string): Promise<string[]> {
  const found = await readdir(dir, { withFileTypes: true }).catch(() => []);
  return found
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
    .reverse()
    .map((name) => join(dir, name));
}

/** Rollout logs in the last few `YYYY/MM/DD` folders, most recently written first. */
async function newestLogs(sessions: string): Promise<Log[]> {
  const days: string[] = [];
  // Walking stays lazy: only the newest years and months are opened.
  outer: for (const year of await foldersNewestFirst(sessions)) {
    for (const month of await foldersNewestFirst(year)) {
      for (const day of await foldersNewestFirst(month)) {
        days.push(day);
        if (days.length === DAYS_TO_LOOK_AT) break outer;
      }
    }
  }
  const logs: Log[] = [];
  for (const day of days) {
    for (const name of await readdir(day).catch(() => [])) {
      if (extname(name) !== ".jsonl") continue;
      const path = join(day, name);
      // Asked of the file, not of the folder listing: on Windows the listing can show an old write time and size
      // while Codex still has the log open.
      const found = await stat(path).catch(() => null);
      if (found !== null) logs.push({ path, modified: found.mtimeMs, length: found.size });
    }
  }
  return logs.sort((a, b) => b.modified - a.modified).slice(0, LOGS_TO_TRY);
}

/** Per Codex folder, the logs last looked at and what they gave. The sidebar asks often and the logs are large, so
 * they are read again only when one of them was written since. */
const last = new Map<string, { readonly logs: string; readonly usage: UsageLimits | null }>();

/** The newest limits Codex logged, or null when there are none to read. */
export async function readLoggedUsage(home: string): Promise<UsageLimits | null> {
  const logs = await newestLogs(join(home, "sessions"));
  const signature = JSON.stringify(logs);
  const known = last.get(home);
  if (known?.logs === signature) return known.usage;
  // A log that couldn't be opened (Windows lets a writer lock it) is tried again next time rather than remembered.
  let failed = false;
  let usage: UsageLimits | null = null;
  for (const log of logs) {
    usage = await readLog(log.path).catch(() => {
      failed = true;
      return null;
    });
    if (usage !== null) break;
  }
  if (!failed) last.set(home, { logs: signature, usage });
  return usage;
}

/** Asks `codex app-server` for the limits, over its own JSON-RPC. */
export const askAppServer = (program: string, args: readonly string[], cwd: string): Effect.Effect<UsageLimits, Failure> =>
  Effect.scoped(
    Effect.gen(function* () {
      /** What the server itself refused with, which a connection's error words differently. */
      let refused: string | null = null;
      const connection = yield* launch({ program, args, cwd, env: yield* agentEnv() }, (event) => {
        if (event.type === "requestFailed") refused = event.error.message;
      }).pipe(Effect.mapError((error) => failure(`codex app-server could not start (${error.message})`, error)));
      const exchange: Effect.Effect<unknown, RequestError, Scope.Scope> = Effect.gen(function* () {
        yield* connection.request("initialize", { clientInfo: { name: "m4code", version: VERSION } });
        connection.notify("initialized", {});
        return yield* connection.request("account/rateLimits/read", null);
      });
      const answer = yield* exchange.pipe(
        Effect.mapError(() =>
          failure(refused === null ? "codex app-server did not answer" : `codex rate limits read failed: ${refused}`),
        ),
        Effect.timeoutOption(PROBE_LIMIT),
      );
      if (Option.isNone(answer)) return yield* failure("codex app-server timed out");
      const usage = parseRpcResponse(answer.value, now());
      return usage === null ? yield* failure("Codex returned no usage limits") : usage;
    }),
  );

const fromAppServer: Effect.Effect<UsageLimits, Failure> = Effect.gen(function* () {
  const program = yield* find("codex");
  if (program === null) return yield* failure("codex CLI was not found on PATH");
  return yield* askAppServer(program, ["app-server"], dataDir());
});

/** Codex's limits: asked of `codex app-server`, else what its logs say when it isn't installed or does not answer. */
export const codexLimits = (ask: Effect.Effect<UsageLimits, Failure> = fromAppServer): Effect.Effect<UsageLimits, Failure> =>
  Effect.catch(ask, (error) => {
    // A signed-out account's old reading would read as current.
    if (looksLikeAuthError(error.message)) return Effect.fail(error);
    return Effect.flatMap(
      Effect.promise(() => readLoggedUsage(codexHome())),
      (logged) => (logged === null ? Effect.fail(error) : Effect.succeed(logged)),
    );
  });
