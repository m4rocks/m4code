/** Usage windows as last read from each harness. */
import { failure, messageOf } from "../base/errors.ts";
import { type Base, number, numberOrNull, text } from "./connection.ts";
import { nowMs } from "./store.ts";

export interface StoredWindow {
  readonly harness: string;
  readonly id: string;
  readonly label: string;
  readonly usedPct: number | null;
  readonly resetsAt: number | null;
  readonly durationMins: number | null;
  readonly checkedAt: number;
}

const INSERT =
  "INSERT INTO usage_windows (harness, window_id, label, used_pct, resets_at, window_duration_mins, checked_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)";

/** The percentage is a single-precision number, so what is stored does not carry digits it never had. */
const single = (value: number | null): number | null => (value === null ? null : Math.fround(value));

export const withUsage = <T extends Base>(Parent: T) =>
  class extends Parent {
    saveUsageWindow(
      harness: string,
      id: string,
      label: string,
      usedPct: number | null,
      resetsAt: number | null,
      durationMins: number | null,
    ): void {
      this.write(
        `${INSERT}
         ON CONFLICT(harness, window_id) DO UPDATE SET label = excluded.label, used_pct = excluded.used_pct, resets_at = excluded.resets_at,
         window_duration_mins = excluded.window_duration_mins, checked_at = excluded.checked_at`,
        harness,
        id,
        label,
        single(usedPct),
        resetsAt,
        durationMins,
        nowMs(),
      );
    }

    /** A complete reading replaces the previous model groups together. Keeps the last reading and throws on failure. */
    replaceUsageWindows(harness: string, windows: readonly StoredWindow[]): void {
      try {
        this.transaction(() => {
          this.prepare("DELETE FROM usage_windows WHERE harness = ?1").run(harness);
          for (const w of windows) {
            this.prepare(INSERT).run(harness, w.id, w.label, single(w.usedPct), w.resetsAt, w.durationMins, w.checkedAt);
          }
        });
      } catch (error) {
        throw failure(messageOf(error), error);
      }
    }

    usageWindows(): StoredWindow[] {
      return this.rows("SELECT harness, window_id, label, used_pct, resets_at, window_duration_mins, checked_at FROM usage_windows").map(
        (row) => ({
          harness: text(row["harness"]),
          id: text(row["window_id"]),
          label: text(row["label"]),
          usedPct: numberOrNull(row["used_pct"]),
          resetsAt: numberOrNull(row["resets_at"]),
          durationMins: numberOrNull(row["window_duration_mins"]),
          checkedAt: number(row["checked_at"]),
        }),
      );
    }
  };
