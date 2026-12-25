import type { Harness } from "@/protocol/Harness";
import type { ThreadSummary } from "@/protocol/ThreadSummary";

import { refuse, type RpcError } from "../base/errors.ts";
import { at, count, isObject, type JsonObject, text } from "../base/json.ts";
import { byteLength } from "../base/text.ts";
import { v7 } from "../base/uuid.ts";
import { cacheReads, parseTurnUsage } from "../harness/thread/usage.ts";
import type { TurnRecord } from "../session/ports.ts";
import { parseJson } from "../store/decode.ts";
import type { Db } from "../store/db.ts";
import type { StoredWindow } from "../store/usage.ts";
import { modelWindows } from "../usage/windows.ts";

/**
 * What m4code measured of its own sessions' turns: times, tokens and cache hits, never prompts or replies. Its suggestions
 * learn from it, and linked desktops share it.
 */
export type Observation = JsonObject;

/** Rows in one sync with a linked desktop. One is a few hundred bytes, so this stays well under the 2 MB a request may be. */
export const SYNC_ROWS = 2_000;

const MAX_ROWS = 10_000;
/** How far ahead another computer's clock may be. */
const MAX_SKEW = 300_000;

/** Ratings older versions let users give, still in stored rows and in what linked desktops send. */
const FEEDBACK: readonly unknown[] = ["Helpful", "Too shallow", "Too verbose", "Missed the point"];

const isUuid = (value: unknown): boolean => typeof value === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);
const isWords = (max: number) => (value: unknown): boolean => typeof value === "string" && byteLength(value) <= max;
const isCount = (value: unknown): boolean => count(value) !== null;
const isFlag = (value: unknown): boolean => typeof value === "boolean";
const isPercent = (value: unknown): boolean => typeof value === "number" && value >= 0 && value <= 100;

const FIELDS: Readonly<Record<string, (value: unknown) => boolean>> = {
  id: isUuid,
  at: isCount,
  updated: isCount,
  role: isWords(512),
  model: isWords(512),
  harness: isWords(512),
  effort: isWords(512),
  reason: isWords(512),
  kind: isWords(64),
  feedback: (value) => FEEDBACK.includes(value),
  failed: isFlag,
  rewound: isFlag,
  bust: isFlag,
  input: isCount,
  output: isCount,
  cached: isCount,
  written: isCount,
  durationMs: isCount,
  entry: isCount,
  context: isCount,
  gap: isCount,
  quota: isPercent,
  forecast: isPercent,
};
const REQUIRED = ["id", "at", "role", "model", "harness", "effort", "reason"];

/** Known fields only, each of the right type and size. */
function isValid(row: unknown, now: number): row is Observation {
  if (!isObject(row) || !REQUIRED.every((key) => Object.hasOwn(row, key))) return false;
  if (!Object.entries(row).every(([key, value]) => Object.hasOwn(FIELDS, key) && FIELDS[key]?.(value) === true)) return false;
  const [made, updated] = [row["at"] as number, (row["updated"] ?? row["at"]) as number];
  return updated >= made && updated <= now + MAX_SKEW;
}

export class Observations {
  readonly #db: Db;

  constructor(db: Db) {
    this.#db = db;
  }

  #rows(order: "at" | "updated", limit: number): Observation[] {
    return this.#db.rows(`SELECT data FROM observations ORDER BY ${order} DESC, id LIMIT ?1`, limit).flatMap((row) => {
      const data = parseJson(row["data"]);
      return isObject(data) ? [data] : [];
    });
  }

  /** The newest turns. */
  latest(limit: number): Observation[] {
    return this.#rows("at", limit);
  }

  /** The most recently changed, for a linked desktop. */
  changed(limit: number): Observation[] {
    return this.#rows("updated", limit);
  }

  #one(id: unknown): Observation | null {
    const data = typeof id === "string" ? parseJson(this.#db.row("SELECT data FROM observations WHERE id = ?1", id)?.["data"]) : undefined;
    return isObject(data) ? data : null;
  }

  /** Every row must be valid, or nothing is written. Whether anything changed. */
  add(rows: readonly unknown[]): boolean | RpcError {
    const now = Date.now();
    if (rows.length > MAX_ROWS || !rows.every((row) => isValid(row, now))) return refuse("bad_request", "Malformed intelligence request.");
    return this.#write(rows as readonly Observation[]);
  }

  /** What a linked desktop sent: a bad row, or one from a clock that is far ahead, is skipped on its own. */
  addFromPeer(rows: readonly unknown[]): boolean {
    const now = Date.now();
    return this.#write(rows.slice(0, MAX_ROWS).filter((row): row is Observation => isValid(row, now)));
  }

  /** The newest copy of a row wins, on every desktop alike. */
  #write(rows: readonly Observation[]): boolean {
    return this.#db.attemptTransaction(false, () => {
      let changed = false;
      const insert = this.#db.prepare(
        `INSERT INTO observations VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(id) DO UPDATE SET data = excluded.data, updated = excluded.updated
         WHERE excluded.updated > observations.updated OR (excluded.updated = observations.updated AND excluded.data > observations.data)`,
      );
      for (const row of rows) {
        const made = row["at"] as number;
        changed = insert.run(row["id"] as string, made, (row["updated"] as number | undefined) ?? made, JSON.stringify(row)).changes > 0 || changed;
      }
      return changed;
    });
  }

  /**
   * Keep a finished turn. `gap` is how long the session sat idle before it, and `bust` marks one whose cache was lost for a
   * known reason (a compaction, a rewind, a change of model or effort), so it never counts as an expiry.
   */
  record(thread: ThreadSummary, turn: TurnRecord): void {
    const now = Date.now();
    const { result, from, kind } = turn;
    const id = v7();
    const row: Record<string, unknown> = {
      id,
      at: now,
      durationMs: Math.max(now - turn.startedAt, 0),
      role: "Manual",
      model: thread.model ?? "",
      effort: thread.effort ?? "",
      harness: thread.harness,
      kind,
      entry: from,
      reason: "",
      failed: at(result, "stopReason") !== "end_turn",
    };
    const usage = at(result, "usage");
    const tokens = parseTurnUsage(usage);
    if (tokens !== null) {
      Object.assign(row, { input: tokens.input_tokens, output: tokens.output_tokens, written: tokens.cached_write_tokens });
      if (cacheReads(usage) !== null) row["cached"] = tokens.cached_read_tokens;
    }
    this.#db.updateThreadMeta(turn.threadId, (meta) => {
      if (kind === "compact") {
        // A compaction rewrites the conversation: whatever comes next starts cold.
        meta["cacheBust"] = "compaction";
        meta["lastTurnEnd"] = now;
      }
      if (kind !== "turn") return;
      const worker = text(meta["asymmetricKind"]);
      if (worker !== null) Object.assign(row, { role: worker, kind: worker });
      const last = count(meta["lastTurnEnd"]);
      if (last !== null) row["gap"] = Math.max(turn.startedAt - last, 0);
      if (Object.hasOwn(meta, "cacheBust")) {
        // A handoff notes the reason, and a move that needs none leaves it null.
        if (meta["cacheBust"] !== null) row["bust"] = true;
        delete meta["cacheBust"];
      }
      if (thread.context !== null) row["context"] = thread.context.used;
      meta["observations"] = { ...(isObject(meta["observations"]) ? meta["observations"] : {}), [String(from)]: id };
      meta["lastTurnEnd"] = now;
      // The last few turns, kept apart from the entries so that a rewind, which drops entries, still counts.
      const recent: unknown[] = Array.isArray(meta["recent"]) ? meta["recent"] : [];
      meta["recent"] = [...recent, id].slice(-4);
    });
    this.add([row]);
  }

  /** A rewind undoes the turns from `length` on: they count against the setting that made them, and what follows starts
   * cold. */
  rewound(threadId: string, length: number): void {
    const gone = this.#db.updateThreadMeta(threadId, (meta) => {
      meta["cacheBust"] = "rewind";
      const known = Object.entries(isObject(meta["observations"]) ? meta["observations"] : {});
      const isGone = ([index]: readonly [string, unknown]) => Number(index) >= length;
      if (known.length > 0) meta["observations"] = Object.fromEntries(known.filter((entry) => !isGone(entry)));
      return known.filter(isGone).map(([, id]) => id);
    });
    for (const id of gone) {
      const row = this.#one(id);
      // Newer than the row it replaces, also within the same millisecond, or the old copy would win.
      if (row !== null) this.add([{ ...row, rewound: true, updated: Math.max(Date.now(), (count(row["updated"]) ?? count(row["at"]) ?? 0) + 1) }]);
    }
  }

  /** Give a rise in weekly use to the one turn that ran between two readings. Others may spend from the same account, so it
   * is always an estimate. */
  attribute(harness: Harness, before: readonly StoredWindow[]): void {
    const after = this.#db.usageWindows();
    for (const window of after) {
      if (window.harness !== harness || !window.id.endsWith("seven_day") || window.resetsAt === null || window.usedPct === null) continue;
      const old = before.find((row) => row.harness === harness && row.id === window.id && row.resetsAt === window.resetsAt);
      if (old === undefined || old.usedPct === null || window.usedPct <= old.usedPct || window.checkedAt - old.checkedAt > 900_000) continue;
      const run = this.#db.row(
        `SELECT thread_id, entry_index FROM runs WHERE harness = ?1 AND (ended_at IS NULL OR ended_at > ?2) AND started_at <= ?3
         GROUP BY harness HAVING count(*) = 1 AND min(started_at) >= ?2 AND max(ended_at) <= ?3`,
        harness,
        old.checkedAt,
        window.checkedAt,
      );
      if (run === null) continue;
      const row = this.#one(at(this.#db.threadMeta(run["thread_id"] as string), "observations", String(run["entry_index"])));
      if (row === null || (row["quota"] ?? null) !== null) continue;
      if (!modelWindows(after, harness, text(row["model"])).some((spent) => spent.id === window.id)) continue;
      this.add([{ ...row, quota: window.usedPct - old.usedPct, updated: Date.now() }]);
    }
  }

  /**
   * How long this agent and model were seen to keep a prompt cache, in minutes. It takes a repeatable boundary: a lone miss
   * can be an eviction, and a hit after a longer pause contradicts the shorter expiry. The shorter of the two longest hits
   * counts, never a gap that missed.
   */
  measuredMinutes(thread: ThreadSummary): number | null {
    if (thread.model === null || thread.model === "") return null;
    const [hits, misses]: [number[], number[]] = [[], []];
    for (const row of this.latest(2_000)) {
      if (row["harness"] !== thread.harness || row["model"] !== thread.model || row["kind"] !== "turn") continue;
      if (row["bust"] === true || row["failed"] !== false || row["rewound"] === true) continue;
      const [gap, input, cached] = [count(row["gap"]), count(row["input"]), count(row["cached"])];
      if (gap === null || input === null || cached === null || input < 2_000 || gap > 86_400_000) continue;
      if (cached / input >= 0.5) hits.push(gap);
      if (cached / input < 0.1) misses.push(gap);
    }
    hits.sort((a, b) => b - a);
    misses.sort((a, b) => a - b);
    const [longest, warm] = hits;
    const [shortest, cold] = misses;
    if (longest === undefined || warm === undefined || shortest === undefined || cold === undefined) return null;
    // Both hits and both misses must be on either side of the same narrow interval.
    const narrow = cold - warm <= Math.max(Math.floor(warm / 5), 60_000);
    return warm >= 60_000 && longest < shortest && narrow ? Math.floor(warm / 60_000) : null;
  }
}
