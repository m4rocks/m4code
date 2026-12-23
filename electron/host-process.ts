/**
 * The host as a child of the app: started, listened to, started again when it dies, and ended. The contract is in
 * `host/main.ts`: JSON lines with an `m4code` key on stdout, `prepareUpdate` on stdin, and a closed stdin ends it.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { createInterface } from "node:readline";

import type { NotifyKind } from "@/protocol/NotifyKind";

import { RecoveryBudget } from "./recovery.ts";

export interface HostNotice {
  readonly threadId: string | null;
  readonly title: string;
  readonly body: string;
  readonly kind: NotifyKind;
}

export type HostMessage =
  | { readonly type: "ready" | "attach"; readonly url: string }
  | { readonly type: "error"; readonly message: string }
  | { readonly type: "notify"; readonly notice: HostNotice }
  | { readonly type: "update"; readonly error: string | null };

const textOf = (value: unknown): string | null => (typeof value === "string" ? value : null);

/** A line of the host's stdout, or null for anything that is not part of the contract. */
export function readHostLine(line: string): HostMessage | null {
  let said: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(line);
    if (typeof parsed !== "object" || parsed === null) return null;
    said = parsed as Record<string, unknown>;
  } catch {
    return null;
  }
  switch (said["m4code"]) {
    case "ready":
    case "attach": {
      const url = textOf(said["url"]);
      return url === null ? null : { type: said["m4code"], url };
    }
    case "error":
      return { type: "error", message: textOf(said["message"]) ?? "The host did not start." };
    case "notify": {
      const [title, body, kind] = [textOf(said["title"]), textOf(said["body"]), textOf(said["kind"])];
      if (title === null || body === null || kind === null) return null;
      return { type: "notify", notice: { threadId: textOf(said["threadId"]), title, body, kind: kind as NotifyKind } };
    }
    case "update":
      return { type: "update", error: textOf(said["error"]) };
    default:
      return null;
  }
}

export interface Connection {
  /** `ws://127.0.0.1:port/ws`. */
  readonly url: string;
  readonly token: string;
  /** Another process runs the host: this app only shows it, and ends nothing. */
  readonly attached: boolean;
}

export interface HostCommand {
  readonly program: string;
  readonly args: readonly string[];
  readonly env: NodeJS.ProcessEnv;
}

export interface Timings {
  /** How long a host has to say it is listening. */
  readonly readyMs: number;
  /** How long it has to end by itself; it gives itself 10 s. */
  readonly quitMs: number;
  /** A host that ran this long starts the count of crashes again. */
  readonly stableMs: number;
  readonly firstDelayMs: number;
}

const TIMINGS: Timings = { readyMs: 60_000, quitMs: 12_000, stableMs: 60_000, firstDelayMs: 500 };
/** Restarts in a row before the app stops trying. */
const MAX_RESTARTS = 5;
/** The host's answer to a command line it cannot read: starting it again would end the same way. */
const BAD_COMMAND_LINE = 2;
const PREPARE_WAIT_MS = 30_000;

export interface SupervisorNeeds {
  readonly command: HostCommand;
  /** The token the running host wrote to `host.json`. */
  readonly token: () => string | null;
  readonly log: (level: "INFO" | "WARN" | "ERROR", message: string) => void;
  readonly notify: (notice: HostNotice) => void;
  /** A host started again after a crash: it has a new address and token. */
  readonly restarted: (connection: Connection) => void;
  /** It keeps dying, or cannot start again. */
  readonly gaveUp: (why: string) => void;
  readonly timings?: Partial<Timings>;
}

interface Running {
  readonly child: ChildProcess;
  readonly exited: Promise<number | null>;
}

export class HostSupervisor {
  readonly #needs: SupervisorNeeds;
  readonly #timings: Timings;
  readonly #budget = new RecoveryBudget(MAX_RESTARTS, Number.POSITIVE_INFINITY);
  #running: Running | null = null;
  #connection: Connection | null = null;
  #stopping = false;
  #retry: NodeJS.Timeout | null = null;
  #stable: NodeJS.Timeout | null = null;
  #updateAnswer: ((error: string | null) => void) | null = null;

  constructor(needs: SupervisorNeeds) {
    this.#needs = needs;
    this.#timings = { ...TIMINGS, ...needs.timings };
  }

  get connection(): Connection | null {
    return this.#connection;
  }

  get pid(): number | null {
    return this.#running?.child.pid ?? null;
  }

  /** Rejects with the host's own words when it does not start. */
  start(): Promise<Connection> {
    this.#stopping = false;
    this.#budget.clear();
    return this.#launch();
  }

  #launch(): Promise<Connection> {
    const { command, log } = this.#needs;
    return new Promise((resolve, reject) => {
      const child = spawn(command.program, command.args, {
        env: command.env,
        stdio: ["pipe", "pipe", "pipe"],
        // Its own process group, and on Windows outside libuv's job: a host whose parent dies must live long enough to
        // end its agents and save their turns, which it does when stdin closes.
        detached: true,
        windowsHide: true,
      });
      let settled = false;
      let failureWords: string | null = null;
      let spawnError: Error | null = null;
      const exited = new Promise<number | null>((done) => {
        child.once("error", (error) => {
          spawnError = error;
          done(null);
        });
        // `close` rather than `exit`: what the host last wrote has been read by then.
        child.once("close", (code) => done(code));
      });
      const running: Running = { child, exited };
      this.#running = running;
      const late = setTimeout(() => {
        failureWords = "The host took too long to start.";
        killTree(child);
      }, this.#timings.readyMs);
      const settle = (): boolean => {
        if (settled) return false;
        settled = true;
        clearTimeout(late);
        return true;
      };

      child.stdin!.on("error", () => undefined);
      createInterface({ input: child.stderr! }).on("line", (line) => log("WARN", `host: ${line}`));
      createInterface({ input: child.stdout! }).on("line", (line) => {
        const message = readHostLine(line);
        if (message === null) return;
        if (message.type === "notify") return this.#needs.notify(message.notice);
        if (message.type === "update") return this.#updateAnswer?.(message.error);
        if (message.type === "error") {
          failureWords = message.message;
          return;
        }
        const token = this.#needs.token();
        if (token === null) {
          failureWords = "The host did not say how to sign in to it.";
          killTree(child);
          return;
        }
        if (!settle()) return;
        this.#connection = { url: message.url, token, attached: message.type === "attach" };
        if (message.type === "ready") this.#stable = setTimeout(() => this.#budget.clear(), this.#timings.stableMs);
        resolve(this.#connection);
      });

      void exited.then((code) => {
        if (this.#running === running) this.#running = null;
        if (this.#stable !== null) clearTimeout(this.#stable);
        this.#updateAnswer?.("The host stopped. Try again once it is back.");
        const words = failureWords ?? spawnError?.message ?? `The host stopped (exit code ${code}).`;
        if (settle()) {
          reject(Object.assign(new Error(words), { exitCode: code }));
          return;
        }
        // An attached host is another process's: this one said so and left.
        if (this.#stopping || this.#connection?.attached) return;
        log("ERROR", words);
        this.#connection = null;
        this.#restart(code, words);
      });
    });
  }

  #restart(code: number | null, words: string): void {
    const delay = code === BAD_COMMAND_LINE ? null : this.#budget.next(Date.now(), this.#timings.firstDelayMs);
    if (delay === null) {
      this.#needs.gaveUp(words);
      return;
    }
    this.#retry = setTimeout(() => {
      this.#retry = null;
      this.#launch().then(
        (connection) => this.#needs.restarted(connection),
        (error: Error & { exitCode?: number | null }) => {
          this.#needs.log("ERROR", error.message);
          if (!this.#stopping) this.#restart(error.exitCode ?? null, error.message);
        },
      );
    }, delay);
  }

  /** Ask the host to stop its idle sessions for an update; the answer is why it may not, or null. */
  prepareUpdate(): Promise<string | null> {
    const stdin = this.#running?.child.stdin;
    if (stdin === null || stdin === undefined) return Promise.resolve("The host is not running. Try again once it is back.");
    return new Promise((resolve) => {
      const late = setTimeout(() => this.#updateAnswer?.("The host did not answer. Try again."), PREPARE_WAIT_MS);
      this.#updateAnswer = (error) => {
        clearTimeout(late);
        this.#updateAnswer = null;
        resolve(error);
      };
      stdin.write(`${JSON.stringify({ m4code: "prepareUpdate" })}\n`);
    });
  }

  /** End the host and wait for it, killing it and all it started when it takes too long. */
  async stop(): Promise<void> {
    this.#stopping = true;
    if (this.#retry !== null) clearTimeout(this.#retry);
    if (this.#stable !== null) clearTimeout(this.#stable);
    this.#retry = null;
    const running = this.#running;
    this.#connection = null;
    if (running === null) return;
    running.child.stdin?.end();
    let late: NodeJS.Timeout | undefined;
    const ended = await Promise.race([
      running.exited.then(() => true),
      new Promise<false>((resolve) => {
        late = setTimeout(() => resolve(false), this.#timings.quitMs);
      }),
    ]);
    clearTimeout(late);
    if (ended) return;
    this.#needs.log("WARN", "the host did not end in time, so it was ended");
    killTree(running.child);
    await running.exited;
  }
}

/** The process and everything it started. On Windows that is `taskkill`'s tree; elsewhere the child's process group. */
export function killTree(child: ChildProcess): void {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === "win32") {
    const taskkill = `${process.env["SystemRoot"] ?? "C:\\Windows"}\\System32\\taskkill.exe`;
    spawn(taskkill, ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }).on("error", () => child.kill("SIGKILL"));
  } else {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      child.kill("SIGKILL");
    }
  }
}
