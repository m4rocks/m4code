import type { ChildProcess } from "node:child_process";
import { basename } from "node:path";
import type { Readable, Writable } from "node:stream";

import { Deferred, Effect, type Scope } from "effect";

import { type Failure, failure } from "../../base/errors.ts";
import { at, integer, text } from "../../base/json.ts";
import { killTree, start } from "../../platform/command.ts";
import { type AgentError, authenticationRequired, errorDetail, RequestError } from "./errors.ts";

/** How to start a harness's ACP server. `env` is its whole environment. */
export interface Launch {
  readonly program: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
}

/** What the agent sends without being asked. */
export type AgentEvent =
  | { readonly type: "requestFailed"; readonly error: AgentError }
  | { readonly type: "authentication"; readonly params: unknown }
  /** A `session/update` notification and the session it belongs to. */
  | { readonly type: "update"; readonly sessionId: string | null; readonly update: unknown }
  /** `session/request_permission`: answer it with `respond` and the request's id. */
  | { readonly type: "permission"; readonly id: unknown; readonly params: unknown }
  /** `elicitation/create` or `session/elicitation`: a structured question from the agent. */
  | { readonly type: "elicitation"; readonly id: unknown; readonly params: unknown }
  /** The connection ended while the process still ran, or it never had one. */
  | { readonly type: "exited"; readonly reason: string }
  /** The agent's process ended; the message is its last words on stderr, if any. */
  | { readonly type: "processExited"; readonly code: number | null; readonly message: string }
  /** A notification of the agent's own (an ACP extension method); its adapter may read it. */
  | { readonly type: "extension"; readonly method: string; readonly params: unknown };

/** The session an event is about, when it names one. */
export function sessionOf(event: AgentEvent): string | null {
  if (event.type === "update") return event.sessionId;
  return event.type === "permission" || event.type === "elicitation" ? text(at(event.params, "sessionId")) : null;
}

export interface Connection {
  /** Ask the agent for something. Interrupting stops waiting for the answer; the agent is not told. */
  readonly request: (method: string, params: unknown) => Effect.Effect<unknown, RequestError>;
  readonly notify: (method: string, params: unknown) => void;
  /** Answer a request the agent made. */
  readonly respond: (id: unknown, result: unknown) => void;
  /** End the agent, once: politely first, then by force. Done only when its process is gone, so a replacement can take
   * over its session. */
  readonly terminate: Effect.Effect<void>;
}

const STOPPED = "the agent stopped";
const CLOSED = "The agent connection closed unexpectedly. Retry the session to reconnect.";
/** Lines of stderr kept to explain an exit; never logged. */
const LAST_WORDS = 5;
/** How long stderr gets to deliver the reason after stdout closed. */
const REASON_WAIT = "200 millis";
/** How long an agent gets to stop by itself once its input closed. */
const POLITE_WAIT = "3 seconds";

/** While the host is ending, waiting that long for agents is not wanted: save first, then end every tree at once. */
let forcedShutdowns = 0;
export const beginForcedShutdown = (): (() => void) => {
  forcedShutdowns++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    forcedShutdowns--;
  };
};

/** Calls `line` with each line of `stream`. Split as bytes, and joined once per line: a long conversation replays as
 * lines of many megabytes. */
function eachLine(stream: Readable, line: (bytes: Buffer) => void, end: () => void): void {
  let parts: Buffer[] = [];
  stream.on("data", (chunk: Buffer) => {
    let from = 0;
    for (let at = chunk.indexOf(10); at >= 0; at = chunk.indexOf(10, from)) {
      parts.push(chunk.subarray(from, at));
      const whole = parts.length === 1 && parts[0] !== undefined ? parts[0] : Buffer.concat(parts);
      parts = [];
      from = at + 1;
      line(whole);
    }
    if (from < chunk.length) parts.push(chunk.subarray(from));
  });
  stream.once("close", () => {
    if (parts.length > 0) line(Buffer.concat(parts));
    end();
  });
  // An error closes the stream, which is what ends the connection.
  stream.on("error", () => undefined);
}

function parse(line: Buffer): unknown {
  try {
    return JSON.parse(line.toString("utf8"));
  } catch {
    // Some servers print a banner or a log line on stdout; only JSON is the protocol.
    return undefined;
  }
}

/**
 * Talk to an agent over its stdout and stdin: newline-delimited JSON-RPC. `emit` gets what it sends unasked, in order,
 * before any reply that came after it. The agent ends with the scope.
 */
export const connect = (
  streams: { readonly stdout: Readable; readonly stdin: Writable; readonly stderr?: Readable | null; readonly process?: ChildProcess },
  emit: (event: AgentEvent) => void,
): Effect.Effect<Connection, never, Scope.Scope> =>
  Effect.gen(function* () {
    const pending = new Map<number, (reply: Effect.Effect<unknown, RequestError>) => void>();
    const lastWords: string[] = [];
    let nextId = 1;
    /** Set once by whoever ends the connection first, who then says why. */
    let closed = false;

    const refuseAll = (message: string) => {
      const waiting = [...pending.values()];
      pending.clear();
      for (const answer of waiting) answer(Effect.fail(new RequestError({ message })));
    };
    const write = (message: object) => {
      if (!closed && streams.stdin.writable) streams.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
    };
    streams.stdin.on("error", (error) => {
      if (closed) return;
      closed = true;
      const reason = `The connection to the agent failed: ${error.message}`;
      refuseAll(reason);
      emit({ type: "exited", reason });
    });

    const settle = (id: unknown, message: unknown) => {
      const number = integer(id);
      const answer = number === null ? undefined : pending.get(number);
      if (number === null || answer === undefined) return;
      pending.delete(number);
      const error = at(message, "error");
      if (error === undefined) {
        answer(Effect.succeed(at(message, "result") ?? null));
        return;
      }
      const failed = { code: integer(at(error, "code")), message: text(at(error, "message")) ?? "error", data: at(error, "data") ?? null };
      emit({ type: "requestFailed", error: failed });
      const words = authenticationRequired(failed) ? `Authentication required: ${failed.message}` : errorDetail(failed.message, failed.data);
      answer(Effect.fail(new RequestError({ message: words, code: failed.code })));
    };

    const handle = (message: unknown) => {
      const method = text(at(message, "method"));
      const id = at(message, "id");
      const params = at(message, "params") ?? null;
      if (method === null) {
        if (id !== undefined) settle(id, message);
      } else if (id !== undefined) {
        if (method === "session/request_permission") emit({ type: "permission", id, params });
        else if (method === "elicitation/create" || method === "session/elicitation") emit({ type: "elicitation", id, params });
        // Every other request gets an answer so the agent never waits for one: m4code offers no file system or
        // terminal, and extensions it doesn't know are refused.
        else write({ id, error: { code: -32601, message: "method not found" } });
      } else if (method === "auth/status_update") emit({ type: "authentication", params });
      else if (method === "session/update") {
        emit({ type: "update", sessionId: text(at(params, "sessionId")), update: at(params, "update") ?? null });
      } else emit({ type: "extension", method, params });
    };

    if (streams.stderr) {
      eachLine(
        streams.stderr,
        (line) => {
          lastWords.push(line.toString("utf8"));
          if (lastWords.length > LAST_WORDS) lastWords.shift();
        },
        () => undefined,
      );
    }
    const drained = yield* Deferred.make<void>();
    eachLine(
      streams.stdout,
      (line) => {
        const message = parse(line);
        if (message !== undefined) handle(message);
      },
      () => Effect.runFork(Deferred.succeed(drained, undefined)),
    );
    yield* Effect.forkScoped(
      Effect.gen(function* () {
        yield* Deferred.await(drained);
        const asked = closed;
        closed = true;
        refuseAll(STOPPED);
        yield* Effect.sleep(REASON_WAIT);
        if (asked) return;
        const words = lastWords.map((line) => line.trim()).filter((line) => line !== "").join("\n");
        const child = streams.process;
        if (child !== undefined && (child.exitCode !== null || child.signalCode !== null)) {
          emit({ type: "processExited", code: child.exitCode, message: words });
        } else emit({ type: "exited", reason: words === "" ? CLOSED : words });
      }),
    );

    const terminate = yield* Effect.cached(
      Effect.gen(function* () {
        closed = true;
        refuseAll(STOPPED);
        // Every agent m4code runs exits cleanly when its input ends.
        streams.stdin.end();
        const child = streams.process;
        if (child === undefined) return;
        const gone = Effect.callback<void>((resume) => {
          if (child.exitCode !== null || child.signalCode !== null) {
            resume(Effect.void);
            return;
          }
          const done = () => resume(Effect.void);
          child.once("exit", done);
          return Effect.sync(() => child.off("exit", done));
        });
        if (forcedShutdowns === 0) {
          const left = yield* Effect.timeoutOption(Effect.interruptible(gone), POLITE_WAIT);
          if (left._tag === "Some") return;
        }
        yield* Effect.promise(() => killTree(child));
        yield* gone;
      }).pipe(Effect.uninterruptible),
    );
    yield* Effect.addFinalizer(() => terminate);

    return {
      request: (method, params) =>
        Effect.callback<unknown, RequestError>((resume) => {
          if (closed) {
            resume(Effect.fail(new RequestError({ message: STOPPED })));
            return;
          }
          const id = nextId++;
          pending.set(id, resume);
          write({ id, method, params });
          return Effect.sync(() => pending.delete(id));
        }),
      notify: (method, params) => write({ method, params }),
      respond: (id, result) => write({ id, result }),
      terminate,
    };
  });

/** Start the server and talk to it. Send `initialize` next. */
export const launch = (how: Launch, emit: (event: AgentEvent) => void): Effect.Effect<Connection, Failure, Scope.Scope> =>
  Effect.gen(function* () {
    const child = yield* Effect.callback<ChildProcess, Failure>((resume) => {
      const refused = (error: unknown) =>
        resume(Effect.fail(failure(`${basename(how.program)} could not start: ${error instanceof Error ? error.message : String(error)}`, error)));
      try {
        const started = start(how.program, how.args, { cwd: how.cwd, env: how.env, stdio: ["pipe", "pipe", "pipe"] });
        started.once("error", refused);
        started.once("spawn", () => resume(Effect.succeed(started)));
      } catch (error) {
        refused(error);
      }
    });
    // The pipes exist: they were asked for, and the process started.
    const { stdin, stdout, stderr } = child;
    if (stdin === null || stdout === null) return yield* failure(`${basename(how.program)} could not start (no pipes)`);
    return yield* connect({ stdin, stdout, stderr, process: child }, emit);
  });
