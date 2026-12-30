/** Terminals a host saved on its way out, to respawn at the next start when auto-resume is on. */
import { type Base, number, type Row, text, textOrNull } from "./connection.ts";
import { array, attempt, object, parseJson, required, string, u64 } from "./decode.ts";

/** One saved terminal: everything a fresh shell needs to take its place, plus the scrollback to replay. */
export interface SavedTerminal {
  readonly id: string;
  readonly ownerKey: string;
  readonly clientTerminalId: string | null;
  readonly cwd: string;
  readonly cols: number;
  readonly rows: number;
  /** The last chunk seq handed out; new output takes the next ones. */
  readonly seq: number;
  readonly ring: readonly { seq: number; data: string }[];
  readonly partialFront: boolean;
  readonly createdAt: number;
  readonly lastActivityAt: number;
  readonly savedAt: number;
}

const ringChunk = (value: unknown): { seq: number; data: string } => {
  const fields = object(value, "a ring chunk");
  return { seq: required(fields, "seq", u64), data: required(fields, "data", string) };
};

function savedRow(row: Row): SavedTerminal {
  const ring = attempt(array(ringChunk), parseJson(row["ring"])) ?? [];
  return {
    id: text(row["id"]),
    ownerKey: text(row["owner_key"]),
    clientTerminalId: textOrNull(row["client_terminal_id"]),
    cwd: text(row["cwd"]),
    cols: number(row["cols"]),
    rows: number(row["rows"]),
    seq: number(row["seq"]),
    ring,
    // A partial front without a ring would misreport truncation to a caught-up client.
    partialFront: ring.length > 0 && number(row["partial_front"]) !== 0,
    createdAt: number(row["created_at"]),
    lastActivityAt: number(row["last_activity_at"]),
    savedAt: number(row["saved_at"]),
  };
}

const INSERT = `INSERT INTO saved_terminals (id, owner_key, client_terminal_id, cwd, cols, rows, seq, ring, partial_front, created_at, last_activity_at, saved_at)
   VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)`;

export const withSavedTerminals = <T extends Base>(Parent: T) =>
  class extends Parent {
    /**
     * Replaces every saved terminal with `rows`: the live set at the moment the host stopped. Written with
     * statements that throw, so a failed insert rolls the whole replace back instead of committing half of it.
     */
    saveSavedTerminals(rows: readonly SavedTerminal[]): void {
      this.transaction(() => {
        this.prepare("DELETE FROM saved_terminals").run();
        const insert = this.prepare(INSERT);
        for (const row of rows) {
          insert.run(
            row.id,
            row.ownerKey,
            row.clientTerminalId,
            row.cwd,
            row.cols,
            row.rows,
            row.seq,
            JSON.stringify(row.ring),
            row.partialFront ? 1 : 0,
            row.createdAt,
            row.lastActivityAt,
            row.savedAt,
          );
        }
      });
    }

    /** Every saved terminal, most recently active first, so a cap that binds keeps the ones worth keeping. */
    readSavedTerminals(): SavedTerminal[] {
      return this.rows(
        "SELECT id, owner_key, client_terminal_id, cwd, cols, rows, seq, ring, partial_front, created_at, last_activity_at, saved_at FROM saved_terminals ORDER BY last_activity_at DESC",
      ).map(savedRow);
    }

    /** Clears the table. Runs only once the restored terminals are known to be served, so a failed start loses nothing. */
    clearSavedTerminals(): void {
      this.prepare("DELETE FROM saved_terminals").run();
    }
  };
