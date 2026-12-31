/** The `settings_kv` table: JSON values by scope and path. */
import { type Base, text } from "./connection.ts";
import { parseJson } from "./decode.ts";

export const withSettingsTable = <T extends Base>(Parent: T) =>
  class extends Parent {
    /** The stored value, or `null` when there is none or it is not JSON. */
    setting(scope: string, path: string): unknown {
      return parseJson(this.row("SELECT value FROM settings_kv WHERE scope = ?1 AND path = ?2", scope, path)?.["value"]) ?? null;
    }

    /** Stores a value, answering false when the database refused the write. */
    setSetting(scope: string, path: string, value: unknown): boolean {
      return (
        this.write(
          "INSERT INTO settings_kv (scope, path, value) VALUES (?1, ?2, ?3) ON CONFLICT(scope, path) DO UPDATE SET value = excluded.value",
          scope,
          path,
          JSON.stringify(value),
        ) > 0
      );
    }

    settingsInScope(scope: string): [path: string, value: unknown][] {
      return this.rows("SELECT path, value FROM settings_kv WHERE scope = ?1 ORDER BY path", scope).flatMap((row) => {
        const value = parseJson(row["value"]);
        return value === undefined ? [] : [[text(row["path"]), value] as [string, unknown]];
      });
    }
  };
