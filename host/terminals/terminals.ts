import { realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";

import { Deferred, Effect, Exit, Fiber, Scope } from "effect";
import { spawn, type IPty } from "node-pty";

import type { Event } from "@/protocol/Event";

import { messageOf, refuse, type RpcError } from "../base/errors.ts";
import { v7 } from "../base/uuid.ts";
import { childEnv, run } from "../platform/command.ts";
import { loginPathEnv } from "../platform/find.ts";
import { defaultShell } from "../platform/shell.ts";
import type { Client } from "../server/client.ts";
import * as d from "../store/decode.ts";
import type { Area } from "../rpc/dispatch.ts";
import { read, readId } from "../rpc/params.ts";

export type TerminalEvent = Extract<Event, { type: "terminal" | "terminalExit" }>;

export interface TerminalNeeds {
  readonly allows: (path: string) => boolean;
  readonly shell: () => string | null;
  /** Done once the event is on its way to the client, so a slow one holds the program back. */
  readonly publish: (event: TerminalEvent, connection: string) => Effect.Effect<void>;
  readonly env?: () => NodeJS.ProcessEnv;
}

export interface Opening {
  readonly cwd: string;
  readonly program: string;
  readonly args: readonly string[];
  readonly cols: number;
  readonly rows: number;
}

export interface Terminals {
  readonly area: Area;
  readonly hasSessions: () => boolean;
  readonly closeOf: (connection: string) => Effect.Effect<void>;
  readonly closeAll: Effect.Effect<void>;
  readonly openCommand: (
    client: Client,
    opening: Opening,
    onExit?: (code: number | null) => Effect.Effect<void>,
  ) => Effect.Effect<string, RpcError>;
}

interface Session {
  readonly owner: string;
  readonly pty: IPty;
  readonly scope: Scope.Closeable;
  closed: boolean;
  fiber: Fiber.Fiber<void> | null;
}

const missing = () => refuse("not_found", "No such terminal.");
const u16: d.Decoder<number> = (value) => {
  if (typeof value !== "number" || !Number.isInteger(value)) throw d.wrongType(value, "u16");
  if (value < 0 || value > 65535) throw new d.Invalid(`invalid value: integer \`${value}\`, expected u16`);
  return value;
};

function folder(needs: TerminalNeeds, raw: string): Effect.Effect<string, RpcError> {
  return Effect.suspend(() => {
    let path: string;
    try {
      path = realpathSync.native(
        process.platform === "win32" ? resolve(raw) : raw.startsWith("/") ? raw : `${process.cwd()}/${raw}`,
      );
      if (!statSync(path).isDirectory()) return refuse("not_found", `${raw} is not a folder.`);
    } catch {
      return refuse("not_found", `${raw} is not a folder.`);
    }
    return needs.allows(path) ? Effect.succeed(path) : refuse("forbidden", "That folder is outside what this host can open.");
  });
}

/** How much may wait for a client before the program is held back, in UTF-16 units. */
const HOLD_BACK = 1024 * 1024;
/** What goes out at once. */
const CHUNK = 64 * 1024;

/** The next piece to send, never half of a character. */
function firstChunk(text: string): string {
  if (text.length <= CHUNK) return text;
  const last = text.charCodeAt(CHUNK - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? CHUNK - 1 : CHUNK);
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** The host's terminals. Closing the scope ends every one of them. */
export const createTerminals = (needs: TerminalNeeds): Effect.Effect<Terminals, never, Scope.Scope> =>
  Effect.gen(function* () {
    const parent = yield* Scope.Scope;
    const sessions = new Map<string, Session>();
    const end = (id: string): Effect.Effect<void> =>
      Effect.suspend(() => {
        const session = sessions.get(id);
        if (session === undefined) return Effect.void;
        session.closed = true;
        sessions.delete(id);
        return session.fiber === null ? Scope.close(session.scope, Exit.void) : Fiber.interrupt(session.fiber);
      });
    const closeAll = Effect.suspend(() => Effect.forEach([...sessions.keys()], end, { discard: true }));
    yield* Scope.addFinalizer(parent, closeAll);

    const openCommand: Terminals["openCommand"] = (client, opening, onExit) =>
      Effect.gen(function* () {
        if (!client.identity.scopes.includes("terminal"))
          return yield* refuse("forbidden", "This device may not terminal.open (needs the terminal scope).");
        if (client.isGone()) return yield* missing();
        const scope = yield* Scope.fork(parent);
        // A sign-in or an installer needs the user's own PATH, which an app started from the Dock does not have.
        const env = childEnv(needs.env?.() ?? (onExit === undefined ? undefined : yield* loginPathEnv));
        for (const key of Object.keys(env))
          if (/^M4CODE_/i.test(key) || key.toUpperCase() === "ELECTRON_RUN_AS_NODE") delete env[key];
        env["TERM"] = "xterm-256color";
        env["CHERE_INVOKING"] = "1";
        // PTYs need node-pty's native spawn; all auxiliary processes go through command.ts.
        const pty = yield* Effect.try({
          try: () =>
            spawn(opening.program, [...opening.args], {
              cwd: opening.cwd,
              cols: Math.max(1, opening.cols),
              rows: Math.max(1, opening.rows),
              env,
              name: "xterm-256color",
            }),
          catch: (error) => refuse("failed", `${opening.program} could not be started: ${messageOf(error)}`),
        }).pipe(Effect.onError(() => Scope.close(scope, Exit.void)));
        const id = v7();
        const session: Session = { owner: client.connection, pty, scope, closed: false, fiber: null };
        sessions.set(id, session);
        // What the client has not taken yet. The program is held back while it is a lot, as a terminal that is not read
        // holds it back too.
        let waiting = "";
        let paused = false;
        let exited = false;
        let code: number | null = null;
        let changed = Deferred.makeUnsafe<void>();
        const notify = () => void Deferred.doneUnsafe(changed, Exit.void);
        const data = pty.onData((text) => {
          waiting += text;
          if (!paused && waiting.length >= HOLD_BACK) {
            paused = true;
            pty.pause();
          }
          notify();
        });
        const exit = pty.onExit(({ exitCode }) => {
          exited = true;
          code = exitCode;
          notify();
        });
        yield* Scope.addFinalizer(
          scope,
          Effect.gen(function* () {
            data.dispose();
            exit.dispose();
            sessions.delete(id);
            if (!exited) {
              if (process.platform === "win32") yield* run("taskkill", ["/T", "/F", "/PID", String(pty.pid)]).pipe(Effect.ignore);
              else
                yield* Effect.sync(() => {
                  try {
                    process.kill(-pty.pid, "SIGKILL");
                  } catch {
                    /* It may already have exited. */
                  }
                });
              // Killing an already-dead ConPTY spawns node-pty's console-list helper against a stale PID.
              yield* Effect.sync(() => {
                try {
                  if (process.platform !== "win32") pty.kill();
                  else pty.resume();
                } catch {
                  /* Already reaped. */
                }
              });
            }
            if (session.closed && onExit !== undefined) yield* onExit(null);
          }),
        );
        const goOn = () => {
          if (!paused) return;
          paused = false;
          pty.resume();
        };
        const deliver = Effect.gen(function* () {
          for (;;) {
            if (waiting !== "") {
              const data = firstChunk(waiting);
              waiting = waiting.slice(data.length);
              if (waiting.length < HOLD_BACK / 4) goOn();
              yield* needs.publish({ type: "terminal", id, data }, session.owner);
            } else if (exited) {
              yield* needs.publish({ type: "terminalExit", id, code }, session.owner);
              sessions.delete(id);
              if (onExit !== undefined) yield* onExit(code);
              return;
            } else {
              changed = Deferred.makeUnsafe<void>();
              yield* Deferred.await(changed);
            }
          }
        });
        // On Windows node-pty reads for one second after the program ends, then drops the rest: whatever the pipe still
        // holds is taken in as soon as the program is gone.
        const drain = Effect.gen(function* () {
          for (;;) {
            yield* Effect.sleep(200);
            if (paused && !isAlive(pty.pid)) goOn();
          }
        });
        session.fiber = yield* Effect.raceFirst(deliver, drain).pipe(
          Effect.ensuring(Effect.suspend(() => Scope.close(scope, Exit.void))),
          Effect.catchDefect((error) => Effect.logError("terminal output stopped", error)),
          Effect.forkScoped({ startImmediately: true }),
          Scope.provide(parent),
        );
        if (client.isGone()) {
          yield* end(id);
          return yield* missing();
        }
        return id;
      });

    const area: Area = (client, method, params) =>
      Effect.gen(function* () {
        if (method === "terminal.open") {
          const asked = yield* read(params, (p) => ({
            cwd: d.required(p, "cwd", d.string),
            cols: d.required(p, "cols", u16),
            rows: d.required(p, "rows", u16),
          }));
          const cwd = yield* folder(needs, asked.cwd);
          const custom = needs.shell()?.trim() || null;
          const shell = custom === null ? yield* defaultShell(null) : { program: custom, args: [] };
          return { id: yield* openCommand(client, { ...asked, cwd, ...shell }) };
        }
        if (!["terminal.input", "terminal.resize", "terminal.close"].includes(method))
          return yield* refuse("unsupported", `${method} is not available yet.`);
        const parsed = yield* read(params, (p) => ({
          id: d.required(p, "id", d.string),
          data: method === "terminal.input" ? d.required(p, "data", d.string) : "",
          cols: method === "terminal.resize" ? d.required(p, "cols", u16) : 1,
          rows: method === "terminal.resize" ? d.required(p, "rows", u16) : 1,
        }));
        const session = sessions.get(parsed.id);
        if (session !== undefined && session.owner !== client.connection) return yield* missing();
        if (method === "terminal.close") {
          yield* end(yield* readId(params));
          return null;
        }
        if (session === undefined) return yield* missing();
        yield* Effect.try({
          try: () =>
            method === "terminal.input"
              ? session.pty.write(parsed.data)
              : session.pty.resize(Math.max(1, parsed.cols), Math.max(1, parsed.rows)),
          catch: (error) =>
            refuse(
              "failed",
              `${method === "terminal.input" ? "The terminal did not take the input" : "The terminal could not be resized"}: ${messageOf(error)}`,
            ),
        });
        return null;
      });
    return {
      area,
      openCommand,
      hasSessions: () => sessions.size > 0,
      closeAll,
      closeOf: (connection) =>
        Effect.suspend(() =>
          Effect.forEach(
            [...sessions].filter(([, s]) => s.owner === connection).map(([id]) => id),
            end,
            { discard: true },
          ),
        ),
    };
  });
