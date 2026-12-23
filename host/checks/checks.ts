import { realpathSync, statSync } from "node:fs";
import { mkdir, readdir, unlink, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";

import { Clock, Deferred, Effect, Option } from "effect";

import type { PendingRequest } from "@/protocol/PendingRequest";
import type { ThreadSummary } from "@/protocol/ThreadSummary";

import { failure, type Failure } from "../base/errors.ts";
import { at, text } from "../base/json.ts";
import { firstChars } from "../base/text.ts";
import { v7 } from "../base/uuid.ts";
import { guarded } from "../files/access.ts";
import type { Host } from "../host.ts";
import { childEnv, killTree, startScoped } from "../platform/command.ts";
import { loginPathEnv } from "../platform/find.ts";
import { isSameOrUnder } from "../platform/paths.ts";
import { distill } from "./distill.ts";

export const CANCELLED = "The check was cancelled, and its command stopped.";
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
export interface CheckNeeds {
  readonly canFix: (thread: ThreadSummary) => boolean;
  readonly canAdvise: (thread: ThreadSummary) => boolean;
  /** Shows the question in the session and waits for the answer: whether it was allowed, or null when it was dismissed. */
  readonly approve: (session: string, question: PendingRequest) => Effect.Effect<boolean | null, Failure>;
  /** Takes the question away: the check it asked about is gone. */
  readonly withdraw: (session: string, questionId: string) => void;
  /** Leaves the question open for the user, though nobody waits for the answer any more. */
  readonly defer: (session: string, questionId: string) => void;
}
export interface ShellResult {
  readonly code: number;
  readonly raw: string;
  readonly timedOut: boolean;
}
const optString = (args: unknown, key: string): string | null => text(at(args, key))?.trim() || null;

/** Wait for the shell's exit, not pipe closure: a helper can keep a pipe open after its parent exits. */
export const executeShell = (
  command: string,
  cwd: string,
  timeoutMs: number,
  stop: Deferred.Deferred<void>,
  onStarted?: () => void,
): Effect.Effect<ShellResult, Failure> =>
  Effect.scoped(
    Effect.gen(function* () {
      if (yield* Deferred.isDone(stop)) return yield* failure(CANCELLED);
      const path = yield* loginPathEnv;
      const shell = process.platform === "win32" ? "powershell" : "sh";
      const args = process.platform === "win32" ? ["-NoProfile", "-NonInteractive", "-Command", command] : ["-c", command];
      const child = yield* startScoped(shell, args, { cwd, env: childEnv(path), stdio: ["ignore", "pipe", "pipe"] }).pipe(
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

const resolveFolder = (host: Host, session: string, sub: string | null): Effect.Effect<string, Failure> =>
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
      const shown: PendingRequest = {
        kind: "question",
        id: v7(),
        title,
        fields: [
          {
            title,
            field: "answer",
            kind: "Choice",
            options: [
              { value: "allow", label: "Allow once", description: "Run this check command once and distill its output." },
              { value: "decline", label: "Decline", description: "Do not run this command." },
            ],
            note: null,
          },
        ],
      };
      const stopped = Effect.andThen(Deferred.await(stop), Effect.fail(failure(CANCELLED)));
      // Withdrawn once the race is settled: taking the question away answers it, which must not win.
      const withdrawn = Effect.gen(function* () {
        if (yield* Deferred.isDone(stop)) needs.withdraw(asking, shown.id);
      });
      const answer = yield* Effect.raceFirst(needs.approve(asking, shown).pipe(Effect.timeoutOption(remaining * 1000)), stopped).pipe(
        Effect.tapError(() => withdrawn),
      );
      if (Option.isNone(answer)) {
        needs.defer(asking, shown.id);
        return yield* failure("Timed out waiting for command approval.");
      }
      if (answer.value === null) return yield* failure("The approval prompt closed before an answer arrived.");
      if (!answer.value) return yield* failure("The user declined run_check for this command.");
      if ((yield* resolveFolder(host, thread.cwd, optString(args, "cwd"))) !== cwd)
        return yield* failure("The folder changed while the command waited for approval. Run it again.");
    }
    const rawTimeout = at(args, "timeout_seconds");
    const requested = typeof rawTimeout === "number" && Number.isSafeInteger(rawTimeout) && rawTimeout >= 0 ? rawTimeout : 120;
    const remaining = Math.max(0, Math.floor((deadline - (yield* Clock.currentTimeMillis)) / 1000));
    if (remaining === 0) return yield* failure("No time remaining before the tool deadline.");
    const started = yield* Clock.currentTimeMillis;
    const result = yield* executeShell(command, cwd, Math.min(Math.max(5, Math.min(300, requested)), remaining) * 1000, stop);
    const elapsed = (yield* Clock.currentTimeMillis) - started;
    const log = yield* writeLog(host.data, command, cwd, result.raw);
    let summary = distill(command, optString(args, "runner"), result.raw, result.code, elapsed, log, result.timedOut);
    if (result.code === 0 && !result.timedOut)
      host.db.updateThreadMeta(asking, (meta) => {
        if (Object.hasOwn(meta, "consecutiveCheckFailures")) meta["consecutiveCheckFailures"] = 0;
      });
    else {
      const streak = host.db.updateThreadMeta(asking, (meta) => {
        const before = meta["consecutiveCheckFailures"];
        const streak = (typeof before === "number" && Number.isSafeInteger(before) && before >= 0 ? before : 0) + 1;
        meta["consecutiveCheckFailures"] = streak;
        return streak;
      });
      const sessionsOn = thread.parentId === null && !settings.m4code_tools_off.includes("sessions");
      const canFix = sessionsOn && needs.canFix(thread);
      const canAdvise = sessionsOn && needs.canAdvise(thread);
      if (streak === 3) {
        if (canFix && canAdvise)
          summary +=
            "\n\nTip: Three consecutive check failures in this session. Call `ask_advisor` for a focused second opinion if the root cause is unclear, or `offload_fix` to delegate a mechanical repair loop to a fast worker without bloating this context.";
        else if (canFix)
          summary +=
            "\n\nTip: Three consecutive check failures in this session. Consider calling `offload_fix` to delegate the mechanical repair loop to a fast worker without bloating this context.";
        else if (canAdvise)
          summary +=
            "\n\nTip: Three consecutive check failures in this session. Call `ask_advisor` with the failing output and what you tried for a focused second opinion before retrying.";
      } else if (streak === 4 && canAdvise)
        summary +=
          "\n\nTip: Four consecutive check failures in this session. Pause and call `ask_advisor` with the exact failure and what you tried so a strong read-only advisor can help diagnose the root cause instead of repeating failed fixes.";
    }
    return summary;
  });
