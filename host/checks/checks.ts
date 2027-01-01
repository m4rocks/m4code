import { realpathSync, statSync } from "node:fs";
import { mkdir, readdir, unlink, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";

import { Clock, Deferred, Effect } from "effect";

import { failure, type Failure } from "../base/errors.ts";
import { at, text } from "../base/json.ts";
import { firstChars } from "../base/text.ts";
import { v7 } from "../base/uuid.ts";
import { guarded } from "../files/access.ts";
import type { Host } from "../host.ts";
import { childEnv, killTree, startScoped } from "../platform/command.ts";
import { loginPathEnv } from "../platform/find.ts";
import { powershell, powershellArgs } from "../platform/powershell.ts";
import { isSameOrUnder } from "../platform/paths.ts";
import { NO_FILES, type WriteBlock } from "../platform/write-block.ts";
import { projectBlock } from "../threads/project-only.ts";
import { type Approvals, approvalQuestion, awaitApproval } from "./approval.ts";
import { distill } from "./distill.ts";

export const CANCELLED = "The check was cancelled, and its command stopped.";
export const APPROVAL_CLOSED = "The approval prompt closed before an answer arrived.";
const MAX_RAW_BYTES = 2 * 1024 * 1024;

export class Checks {
  readonly #running = new Map<string, { readonly session: string; readonly stop: Deferred.Deferred<void> }>();
  begin(session: string, id: string): Deferred.Deferred<void> {
    const stop = Deferred.makeUnsafe<void>();
    this.#running.set(id, { session, stop });
    return stop;
  }
  end(id: string): void {
    this.#running.delete(id);
  }
  cancel(session: string, id: string | null = null): void {
    for (const [key, running] of this.#running)
      if (running.session === session && (id === null || id === key)) Effect.runSync(Deferred.succeed(running.stop, undefined));
  }
}
export type CheckNeeds = Approvals;
export interface ShellResult {
  readonly code: number;
  readonly raw: string;
  readonly timedOut: boolean;
}
const optString = (args: unknown, key: string): string | null => text(at(args, key))?.trim() || null;

export interface Execution {
  readonly cwd: string;
  readonly timeoutMs: number;
  readonly stop: Deferred.Deferred<void>;
  readonly onStarted?: (() => void) | undefined;
  readonly env?: Readonly<Record<string, string>>;
  /** Drops what it prints instead of answering with it. */
  readonly quiet?: boolean;
  /** Written to its input, which is then closed. Without it the program has none. */
  readonly input?: string;
  /** Holds it to one project. */
  readonly block?: WriteBlock | null;
}

export const executeShell = (command: string, cwd: string, timeoutMs: number, stop: Deferred.Deferred<void>, onStarted?: () => void, block: WriteBlock | null = null) => {
  const windows = process.platform === "win32";
  const [program, args] = windows ? [powershell, powershellArgs(command)] : ["sh", ["-c", command]];
  return execute(program, args, { cwd, timeoutMs, stop, onStarted, block });
};

/** Wait for the program's exit, not pipe closure: a helper can keep a pipe open after its parent exits. */
export const execute = (
  program: string,
  args: readonly string[],
  { cwd, timeoutMs, stop, onStarted, env, quiet, input, block = null }: Execution,
): Effect.Effect<ShellResult, Failure> =>
  Effect.scoped(
    Effect.gen(function* () {
      if (yield* Deferred.isDone(stop)) return yield* failure(CANCELLED);
      const path = yield* loginPathEnv;
      // Finding the `PATH` can take seconds.
      if (yield* Deferred.isDone(stop)) return yield* failure(CANCELLED);
      const asked = { program, args, cwd, env: childEnv({ ...path, ...env, ...block?.env }) };
      const how = block === null ? asked : yield* block.wrap(asked);
      const child = yield* startScoped(how.program, how.args, { cwd: how.cwd, env: how.env, stdio: [input === undefined ? "ignore" : "pipe", quiet ? "ignore" : "pipe", quiet ? "ignore" : "pipe"] }).pipe(
        Effect.mapError((e) => failure(`Could not start command: ${e.message}`, e)),
      );
      const captured: Buffer[][] = [[], []];
      const sizes = [0, 0];
      const ended = Deferred.makeUnsafe<number>();
      const pipes = [Deferred.makeUnsafe<void>(), Deferred.makeUnsafe<void>()];
      for (const [n, pipe] of [child.stdout, child.stderr].entries()) {
        if (pipe === null) {
          yield* Deferred.succeed(pipes[n]!, undefined);
          continue;
        }
        pipe.on("data", (raw: Buffer) => {
          const count = Math.min(raw.length, MAX_RAW_BYTES - sizes[n]!);
          if (count > 0) {
            captured[n]!.push(Buffer.from(raw.subarray(0, count)));
            sizes[n]! += count;
          }
        });
        const done = () => {
          Effect.runSync(Deferred.succeed(pipes[n]!, undefined));
        };
        pipe.once("end", done);
        pipe.once("error", done);
      }
      child.once("exit", (code) => {
        Effect.runSync(Deferred.succeed(ended, code ?? -1));
      });
      const execution = Deferred.await(ended).pipe(
        Effect.map((code) => ({ code, timedOut: false })),
        Effect.timeoutOrElse({ duration: timeoutMs, orElse: () => Effect.succeed({ code: -1, timedOut: true }) }),
      );
      // A program may exit without reading its input; its exit code says what happened.
      child.stdin?.on("error", () => undefined);
      child.stdin?.end(input);
      onStarted?.();
      const result = yield* Effect.raceFirst(execution, Effect.andThen(Deferred.await(stop), Effect.fail(failure(CANCELLED))));
      // The scope finalizer kills the complete group before this returns, also after a timeout or cancellation.
      if (result.timedOut) yield* Effect.promise(() => killTree(child));
      for (const pipe of pipes) yield* Effect.timeoutOption(Deferred.await(pipe), 2_000);
      const blocks = captured.map((chunks) => Buffer.concat(chunks).toString("utf8")).filter((block) => block !== "");
      if (result.timedOut) blocks.push(`Command timed out after ${Math.floor(timeoutMs / 1000)}s.`);
      return { ...result, raw: blocks.reduce((out, more) => out + (out !== "" && !out.endsWith("\n") ? "\n" : "") + more, "") };
    }),
  );

export const resolveFolder = (host: Host, session: string, sub: string | null): Effect.Effect<string, Failure> =>
  Effect.gen(function* () {
    const root = yield* guarded(host.folders, session).pipe(Effect.mapError((e) => failure(e.message)));
    if (sub === null) return root;
    let canonical: string;
    try {
      canonical = realpathSync.native(isAbsolute(sub) ? sub : join(root, sub));
    } catch {
      return yield* failure(`Folder not found: ${sub}`);
    }
    if (!isSameOrUnder(canonical, root) || !statSync(canonical).isDirectory())
      return yield* failure(`\`cwd\` must be a folder inside the session workspace: ${sub}`);
    return canonical;
  });

const writeLog = (data: string, command: string, cwd: string, raw: string): Effect.Effect<string | null> =>
  Effect.promise(async () => {
    const dir = join(data, "check-logs");
    try {
      await mkdir(dir, { recursive: true });
      const path = join(dir, `${v7()}.log`);
      await writeFile(path, `$ ${command}\ncwd: ${cwd}\n---\n${raw}`);
      const files = (await readdir(dir, { withFileTypes: true }))
        .filter((f) => f.isFile())
        .map((f) => f.name)
        .sort();
      for (const old of files.slice(0, Math.max(0, files.length - 80))) await unlink(join(dir, old)).catch(() => undefined);
      return path;
    } catch {
      return null;
    }
  });

export const runCheck = (
  host: Host,
  needs: CheckNeeds,
  asking: string,
  args: unknown,
  deadline: number,
  stop: Deferred.Deferred<void>,
): Effect.Effect<string, Failure> =>
  Effect.gen(function* () {
    const command = optString(args, "command");
    if (command === null) return yield* failure("Pass a non-empty `command` to run.");
    const thread = host.db.thread(asking);
    if (thread === null) return yield* failure("m4code doesn't know this session.");
    const settings = host.settings.current;
    const permission = thread.permission ?? settings.new_session.permission_mode ?? "read-only";
    if (permission === "read-only") return yield* failure("run_check cannot execute commands in ReadOnly mode.");
    const cwd = yield* resolveFolder(host, thread.cwd, optString(args, "cwd"));
    if (yield* Deferred.isDone(stop)) return yield* failure(CANCELLED);
    if (permission === "auto") {
      if (host.sessions.running(asking) === null)
        return yield* failure("This session is not running, so command approval cannot be requested.");
      const remaining = Math.floor((deadline - (yield* Clock.currentTimeMillis)) / 1000);
      if (remaining <= 0) return yield* failure("Timed out before command approval could be answered.");
      const title = `Allow run_check in ${cwd}?\n\`${firstChars(command, 240)}\``;
      const question = approvalQuestion(title, title, "Run this check command once and distill its output.", "Do not run this command.");
      const verdict = yield* awaitApproval(needs, asking, question, stop, remaining * 1000);
      if (verdict === "cancelled") return yield* failure(CANCELLED);
      if (verdict === "timedOut") return yield* failure("Timed out waiting for command approval.");
      if (verdict === "dismissed") return yield* failure(APPROVAL_CLOSED);
      if (verdict === "declined") return yield* failure("The user declined run_check for this command.");
      if ((yield* resolveFolder(host, thread.cwd, optString(args, "cwd"))) !== cwd)
        return yield* failure("The folder changed while the command waited for approval. Run it again.");
    }
    const rawTimeout = at(args, "timeout_seconds");
    const requested = typeof rawTimeout === "number" && Number.isSafeInteger(rawTimeout) && rawTimeout >= 0 ? rawTimeout : 120;
    const remaining = Math.max(0, Math.floor((deadline - (yield* Clock.currentTimeMillis)) / 1000));
    if (remaining === 0) return yield* failure("No time remaining before the tool deadline.");
    const started = yield* Clock.currentTimeMillis;
    const patience = Math.min(Math.max(5, Math.min(300, requested)), remaining) * 1000;
    // Read again: permission or projectOnly may have changed while the command waited for approval.
    const current = host.db.thread(asking);
    if (current === null) return yield* failure("m4code doesn't know this session.");
    const currentPermission = current.permission ?? host.settings.current.new_session.permission_mode ?? "read-only";
    if (currentPermission === "read-only") return yield* failure("run_check cannot execute commands in ReadOnly mode.");
    const held = current.projectOnly === true;
    const result = yield* Effect.scoped(
      Effect.gen(function* () {
        const block = held ? yield* projectBlock(host, current.cwd, NO_FILES) : null;
        return yield* executeShell(command, cwd, patience, stop, undefined, block);
      }),
    );
    const elapsed = (yield* Clock.currentTimeMillis) - started;
    const log = yield* writeLog(host.data, command, cwd, result.raw);
    return distill(command, optString(args, "runner"), result.raw, result.code, elapsed, log, result.timedOut);
  });
