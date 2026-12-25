/** The connection every part of the store reads and writes through. */
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync, type SQLOutputValue, type StatementSync } from "node:sqlite";

import { type Failure, failure, messageOf } from "../base/errors.ts";
import { MIGRATIONS } from "./migrations.ts";
import { nowMs } from "./store.ts";

export type Param = string | number | bigint | Uint8Array | null;
export type Row = Readonly<Record<string, SQLOutputValue>>;

export const text = (value: SQLOutputValue | undefined): string => value as string;
export const number = (value: SQLOutputValue | undefined): number => value as number;
export const textOrNull = (value: SQLOutputValue | undefined): string | null => value as string | null;
export const numberOrNull = (value: SQLOutputValue | undefined): number | null => value as number | null;

/** Runs each migration the database has not had, after checking that the ones it had are this build's. */
function migrate(connection: DatabaseSync): void {
  connection.exec("CREATE TABLE IF NOT EXISTS migrations (ordinal INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL)");
  const applied = connection.prepare("SELECT ordinal, name FROM migrations ORDER BY ordinal").all();
  for (const row of applied) {
    const ordinal = number(row["ordinal"]);
    const name = text(row["name"]);
    const known = MIGRATIONS[ordinal - 1]?.[0];
    if (known === undefined) {
      throw failure(`The database was written by a newer m4code (migration ${name}). Update m4code to open it.`);
    }
    if (known !== name) {
      throw failure(`The database's migration ${ordinal} is ${name}, but this build's is ${known}. Refusing to open it.`);
    }
  }
  const record = connection.prepare("INSERT INTO migrations (ordinal, name, applied_at) VALUES (?1, ?2, ?3)");
  for (let index = applied.length; index < MIGRATIONS.length; index++) {
    const [name, sql] = MIGRATIONS[index]!;
    connection.exec("BEGIN");
    try {
      try {
        connection.exec(sql);
      } catch (error) {
        throw failure(`Migration ${name} failed: ${messageOf(error)}`, error);
      }
      record.run(index + 1, name, nowMs());
      connection.exec("COMMIT");
    } catch (error) {
      if (connection.isTransaction) connection.exec("ROLLBACK");
      throw error;
    }
  }
}

export class Connection {
  static readonly FILE_NAME = "state.sqlite";

  static path(dataDir: string): string {
    return join(dataDir, Connection.FILE_NAME);
  }

  /** The database itself, for the queries other parts of the host own. */
  readonly connection: DatabaseSync;
  readonly #statements = new Map<string, StatementSync>();

  /** Opens and migrates the database at `path`; throws a `Failure`. */
  constructor(path: string) {
    if (path !== ":memory:") {
      try {
        mkdirSync(dirname(path), { recursive: true });
      } catch (error) {
        throw failure(`Could not create ${dirname(path)}: ${messageOf(error)}`, error);
      }
    }
    try {
      this.connection = new DatabaseSync(path);
    } catch (error) {
      throw failure(`Could not open ${path}: ${messageOf(error)}`, error);
    }
    try {
      this.connection.exec(
        path === ":memory:"
          ? "PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; PRAGMA temp_store=MEMORY; PRAGMA cache_size=-32000;"
          : "PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; PRAGMA temp_store=MEMORY; PRAGMA cache_size=-32000; PRAGMA mmap_size=268435456;",
      );
      migrate(this.connection);
    } catch (error) {
      this.connection.close();
      throw isFailure(error) ? error : failure(messageOf(error), error);
    }
  }

  close(): void {
    this.#statements.clear();
    this.connection.close();
  }

  /** A prepared statement, made once per text. Only for fixed texts: every one is kept. */
  prepare(sql: string): StatementSync {
    let statement = this.#statements.get(sql);
    if (statement === undefined) {
      statement = this.connection.prepare(sql);
      this.#statements.set(sql, statement);
    }
    return statement;
  }

  /**
   * Runs `body` as one transaction, and rolls it back if it throws. Inside another transaction it is simply part of
   * that one.
   */
  transaction<T>(body: () => T): T {
    if (this.connection.isTransaction) return body();
    this.connection.exec("BEGIN");
    try {
      const result = body();
      this.connection.exec("COMMIT");
      return result;
    } catch (error) {
      if (this.connection.isTransaction) this.connection.exec("ROLLBACK");
      throw error;
    }
  }

  /** `body` as one transaction whose failure is a no-op, answered with `otherwise`. */
  attemptTransaction<T>(otherwise: T, body: () => T): T {
    try {
      return this.transaction(body);
    } catch {
      return otherwise;
    }
  }

  /** Runs one write and returns how many rows it changed: 0 when it failed. */
  write(sql: string, ...params: Param[]): number {
    try {
      return Number(this.prepare(sql).run(...params).changes);
    } catch {
      return 0;
    }
  }

  /** The query's first row, `null` when there is none or it does not read. */
  row(sql: string, ...params: Param[]): Row | null {
    try {
      return this.prepare(sql).get(...params) ?? null;
    } catch {
      return null;
    }
  }

  rows(sql: string, ...params: Param[]): Row[] {
    return this.prepare(sql).all(...params);
  }
}

const isFailure = (error: unknown): error is Failure => error instanceof Error && "_tag" in error && error._tag === "Failure";

/** What a part of the store is added to. TypeScript only mixes into a constructor that takes `any[]`. */
// oxlint-disable-next-line typescript/no-explicit-any
export type Base = new (...args: any[]) => Connection;
