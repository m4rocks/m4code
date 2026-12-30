/** Events, and the receipts that make a retried command return the first result. */
import { failure, messageOf } from "../base/errors.ts";
import { type Base, number, text } from "./connection.ts";
import { parseJson } from "./decode.ts";
import { nowMs } from "./store.ts";

export interface ReceiptBinding {
  readonly method: string | null;
  readonly caller: string | null;
  readonly fingerprint: string | null;
}

export const withCommands = <T extends Base>(Parent: T) =>
  class extends Parent {
    /** Appends one event and returns its sequence. Runs inside the caller's transaction when there is one. */
    appendEvent(stream: string, kind: string, payload: unknown): number {
      const version = this.prepare("SELECT COALESCE(MAX(stream_version), 0) + 1 AS version FROM events WHERE stream = ?1").get(stream);
      const added = this.prepare("INSERT INTO events (stream, stream_version, kind, payload, at) VALUES (?1, ?2, ?3, ?4, ?5)").run(
        stream,
        number(version?.["version"]),
        kind,
        JSON.stringify(payload),
        nowMs(),
      );
      return Number(added.lastInsertRowid);
    }

    /** The result a command id already produced, or `null` while its call is still running (or never ran). */
    receipt(commandId: string): [sequence: number, result: unknown] | null {
      const row = this.row(
        "SELECT result_sequence, result FROM command_receipts WHERE command_id = ?1 AND result_sequence > 0",
        commandId,
      );
      return row === null ? null : [number(row["result_sequence"]), parseJson(text(row["result"])) ?? null];
    }

    /** The result and request binding a command id already produced, or `null` while running or absent. */
    receiptWithBinding(commandId: string): [sequence: number, result: unknown, binding: ReceiptBinding] | null {
      const row = this.row(
        "SELECT result_sequence, result, method, caller, fingerprint FROM command_receipts WHERE command_id = ?1 AND result_sequence > 0",
        commandId,
      );
      return row === null
        ? null
        : [
            number(row["result_sequence"]),
            parseJson(text(row["result"])) ?? null,
            {
              method: typeof row["method"] === "string" ? row["method"] : null,
              caller: typeof row["caller"] === "string" ? row["caller"] : null,
              fingerprint: typeof row["fingerprint"] === "string" ? row["fingerprint"] : null,
            },
          ];
    }

    /** Takes a command id for this call; false when another call already runs it or holds its result. Throws on SQL errors. */
    claimCommand(commandId: string, threadId: string | null, binding?: Partial<ReceiptBinding>): boolean {
      return (
        Number(
          this.prepare(
            "INSERT OR IGNORE INTO command_receipts (command_id, thread_id, result_sequence, result, created_at, method, caller, fingerprint) VALUES (?1, ?2, 0, 'null', ?3, ?4, ?5, ?6)",
          ).run(commandId, threadId, nowMs(), binding?.method ?? null, binding?.caller ?? null, binding?.fingerprint ?? null).changes,
        ) > 0
      );
    }

    /** Drops a claim whose call did not finish, so a retry may run it. */
    releaseCommand(commandId: string): void {
      this.write("DELETE FROM command_receipts WHERE command_id = ?1 AND result_sequence = 0", commandId);
    }

    /** Drops every open claim, as the host starts: the calls that held them died with the last one. */
    releaseAllCommands(): void {
      this.write("DELETE FROM command_receipts WHERE result_sequence = 0");
    }

    /** Records a command's event and its receipt in one transaction, so a retry returns this result. Throws a `Failure`. */
    commitCommand(
      commandId: string,
      threadId: string | null,
      kind: string,
      payload: unknown,
      result: unknown,
      binding?: Partial<ReceiptBinding>,
    ): number {
      try {
        return this.transaction(() => {
          const sequence = this.appendEvent(threadId === null ? "workspace" : `thread:${threadId}`, kind, payload);
          // The call claimed the id with a pending row first; this fills it in.
          this.prepare(
            `INSERT INTO command_receipts (command_id, thread_id, result_sequence, result, created_at, method, caller, fingerprint) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
             ON CONFLICT(command_id) DO UPDATE SET thread_id = COALESCE(excluded.thread_id, command_receipts.thread_id),
             result_sequence = excluded.result_sequence, result = excluded.result, created_at = excluded.created_at,
             method = COALESCE(excluded.method, command_receipts.method),
             caller = COALESCE(excluded.caller, command_receipts.caller),
             fingerprint = COALESCE(excluded.fingerprint, command_receipts.fingerprint)`,
          ).run(
            commandId,
            threadId,
            sequence,
            JSON.stringify(result),
            nowMs(),
            binding?.method ?? kind,
            binding?.caller ?? null,
            binding?.fingerprint ?? null,
          );
          return sequence;
        });
      } catch (error) {
        throw failure(messageOf(error), error);
      }
    }

    /**
     * Drops the results of commands about no thread once nobody can still be retrying them. A thread's own receipts
     * stay until it goes.
     */
    pruneReceipts(before: number): void {
      this.write("DELETE FROM command_receipts WHERE thread_id IS NULL AND result_sequence > 0 AND created_at < ?1", before);
    }
  };
