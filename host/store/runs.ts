/** Turns, what they used, and the checkpoints taken before them. */
import type { Checkpoint } from "@/protocol/Checkpoint";
import type { TurnSpan } from "@/protocol/TurnSpan";

import { type Base, number, numberOrNull, text, textOrNull } from "./connection.ts";
import { nowMs } from "./store.ts";

/** Token counts for one turn's usage sample. */
export interface Tokens {
  readonly input: number;
  readonly output: number;
  readonly cached: number;
}

export const withRuns = <T extends Base>(Parent: T) =>
  class extends Parent {
    /** A turn starts; `entryIndex` is the first entry it adds, which places it in the conversation (`turnSpans`). */
    startRun(
      threadId: string,
      harness: string,
      model: string | null,
      mode: string | null,
      effort: string | null,
      entryIndex: number | null,
    ): number {
      const next = this.row("SELECT COALESCE(MAX(ordinal), 0) + 1 AS ordinal FROM runs WHERE thread_id = ?1", threadId);
      try {
        const added = this.prepare(
          "INSERT INTO runs (thread_id, ordinal, harness, model, mode, effort, status, started_at, entry_index) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'running', ?7, ?8)",
        ).run(threadId, number(next?.["ordinal"] ?? 1), harness, model, mode, effort, nowMs(), entryIndex);
        return Number(added.lastInsertRowid);
      } catch {
        return 0;
      }
    }

    /**
     * When each turn ran, oldest first. Runs from before the column existed, or cut off by a rewind, have no place in
     * the conversation and are left out.
     */
    turnSpans(threadId: string): TurnSpan[] {
      return this.rows(
        "SELECT entry_index, started_at, ended_at FROM runs WHERE thread_id = ?1 AND entry_index IS NOT NULL ORDER BY id",
        threadId,
      ).map((row) => ({ entryIndex: number(row["entry_index"]), startedAt: number(row["started_at"]), endedAt: numberOrNull(row["ended_at"]) }));
    }

    /**
     * A rewind cut the conversation to `length` entries: the turns that started past the cut no longer have a place in
     * it. Their runs stay, for usage, without one.
     */
    unplaceRunsFrom(threadId: string, length: number): void {
      this.write("UPDATE runs SET entry_index = NULL WHERE thread_id = ?1 AND entry_index >= ?2", threadId, length);
    }

    endRun(run: number, status: string, usage: unknown, error: readonly [kind: string, message: string] | null): void {
      this.write(
        "UPDATE runs SET status = ?2, ended_at = ?3, usage_json = ?4, error_class = ?5, error_message = ?6 WHERE id = ?1",
        run,
        status,
        nowMs(),
        usage === null || usage === undefined ? null : JSON.stringify(usage),
        error?.[0] ?? null,
        error?.[1] ?? null,
      );
    }

    /** Runs left `running` by a host that stopped mid-turn. */
    interruptedRuns(): [run: number, threadId: string][] {
      return this.rows("SELECT id, thread_id FROM runs WHERE status = 'running'").map((row) => [number(row["id"]), text(row["thread_id"])]);
    }

    addUsageSample(threadId: string, harness: string, model: string | null, tokens: Tokens, cost: number | null): void {
      this.write(
        "INSERT INTO usage_samples (thread_id, harness, model, input_tokens, output_tokens, cached_tokens, cost_usd, at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
        threadId,
        harness,
        model,
        tokens.input,
        tokens.output,
        tokens.cached,
        cost,
        nowMs(),
      );
    }

    addCheckpoint(threadId: string, repo: string, checkpoint: Checkpoint): void {
      this.write(
        "INSERT OR REPLACE INTO checkpoints (thread_id, repo, ordinal, ref, entry_index, prompt, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        threadId,
        repo,
        checkpoint.ordinal,
        checkpoint.gitRef,
        checkpoint.entryIndex,
        checkpoint.prompt,
        checkpoint.createdAt,
      );
    }

    checkpoints(threadId: string): Checkpoint[] {
      return this.rows("SELECT ordinal, ref, entry_index, created_at, prompt FROM checkpoints WHERE thread_id = ?1 ORDER BY ordinal", threadId).map(
        (row) => ({
          ordinal: number(row["ordinal"]),
          gitRef: text(row["ref"]),
          entryIndex: number(row["entry_index"]),
          createdAt: number(row["created_at"]),
          prompt: text(row["prompt"]),
        }),
      );
    }

    /** The folder a checkpoint was taken in: its snapshot belongs to that checkout and no other. */
    checkpointRepo(threadId: string, ordinal: number): string | null {
      return textOrNull(this.row("SELECT repo FROM checkpoints WHERE thread_id = ?1 AND ordinal = ?2", threadId, ordinal)?.["repo"]) ?? null;
    }

    dropCheckpointsAfter(threadId: string, ordinal: number): void {
      this.write("DELETE FROM checkpoints WHERE thread_id = ?1 AND ordinal > ?2", threadId, ordinal);
    }
  };
