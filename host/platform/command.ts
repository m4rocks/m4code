import { setTimeout as delay } from "node:timers/promises";
import { type ChildProcess, type SpawnOptions, spawn } from "node:child_process";
import { extname } from "node:path";
import { appendFileSync } from "node:fs";

import { Effect, type Scope } from "effect";

import { type Failure, failure, messageOf } from "../base/errors.ts";

const WINDOWS = process.platform === "win32";

/** The variable that makes Electron's program act as Node. Ours alone: an agent or a shell that inherited it would turn
 * every Electron app it starts into a bare Node. */
const RUN_AS_NODE = "ELECTRON_RUN_AS_NODE";

/** The environment for a program that is not m4code: ours, with `extra` on top. An undefined value removes a name. */
export function childEnv(extra: Readonly<Record<string, string | undefined>> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
  if (extra[RUN_AS_NODE] === undefined) delete env[RUN_AS_NODE];
  for (const name of Object.keys(env)) if (env[name] === undefined) delete env[name];
  return env;
}

/**
 * An argument for a batch file, which `cmd.exe` parses before the program does. Quoting alone is not enough: `%NAME%`
 * expands inside quotes, and a line break ends the command. npm installs its commands as batch files, so agents'
 * programs and prompts come through here.
 */
export function batchArgument(argument: string): string {
  if (/[\r\n\0]/.test(argument)) throw new Error("A batch file cannot take an argument with a line break.");
  // Plain words reach the batch file as written, so `%1` and `%*` in it stay unquoted as with the Rust host.
  if (/^[A-Za-z0-9_./\\:+-]+$/.test(argument)) return argument;
  let quoted = '"';
  let slashes = 0;
  for (const char of argument) {
    if (char === "\\") {
      slashes++;
      quoted += char;
      continue;
    }
    // Backslashes before a quote are doubled, and the quote itself is doubled, which both parsers read as one quote.
    if (char === '"') quoted += `${"\\".repeat(slashes)}"`;
    // An empty substring expansion between the percent signs: `%` stays, and no variable name can form.
    if (char === "%") quoted += "%%cd:~,";
    quoted += char;
    slashes = 0;
  }
  return `${quoted}${"\\".repeat(slashes)}"`;
}

/** How to start `program`, which on Windows may be a batch file that only `cmd.exe` can run. */
function invocation(program: string, args: readonly string[]): { file: string; args: string[]; verbatim: boolean } {
  if (!WINDOWS || ![".cmd", ".bat"].includes(extname(program).toLowerCase())) {
    return { file: program, args: [...args], verbatim: false };
  }
  const line = [`"${program}"`, ...args.map(batchArgument)].join(" ");
  return {
    file: `${process.env["SystemRoot"] ?? "C:\\Windows"}\\System32\\cmd.exe`,
    args: ["/e:ON", "/v:OFF", "/d", "/s", "/c", `"${line}"`],
    verbatim: true,
  };
}

/** Starts a program without a console window. Throws when an argument cannot be passed to it safely. */
export function start(program: string, args: readonly string[], options: SpawnOptions = {}): ChildProcess {
  const how = invocation(program, args);
  return spawn(how.file, how.args, {
    env: childEnv(),
    windowsHide: true,
    // Its own group on Unix, so ending it can end what it started too.
    detached: !WINDOWS,
    ...options,
    windowsVerbatimArguments: how.verbatim,
  });
}

/** The signal is only on its way when `kill` returns, and callers say the programs have stopped. Bounded, for a system
 * that never reaps them. */
async function groupGone(pid: number): Promise<void> {
  for (let tries = 0; tries < 200; tries++) {
    try {
      process.kill(-pid, 0);
    } catch (error) {
      // macOS answers `EPERM` for a group of which only the unreaped are left.
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return;
    }
    await delay(10);
  }
}

/** Ends a process and everything it started, now. Windows has no signal that reaches children, so `taskkill` walks them. */
export function killTree(child: ChildProcess): Promise<void> {
  const pid = child.pid;
  if (pid === undefined) return Promise.resolve();
  if (!WINDOWS) {
    // The group outlives a leader that already exited; a killed group's ID is not reused while members remain.
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // It leads no group of its own.
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }
    return groupGone(pid);
  }
  // The PID of a program that has exited may already be another one's.
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const kill = spawn("taskkill", ["/T", "/F", "/PID", String(pid)], { windowsHide: true, stdio: "ignore" });
    const done = (failed: boolean) => {
      if (failed && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      resolve();
    };
    kill.once("error", () => done(true));
    kill.once("close", () => done(false));
  });
}

export interface Output {
  /** The exit code, or null when a signal ended it. */
  readonly code: number | null;
  readonly stdout: Buffer;
  readonly stderr: string;
}

export interface RunOptions {
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Written to its input, which is then closed. Without it the program has no input to wait on. */
  readonly input?: string | Uint8Array;
}

/** A long-running program that ends, with everything it started, when the scope does. */
export const startScoped = (
  program: string,
  args: readonly string[],
  options: SpawnOptions = {},
): Effect.Effect<ChildProcess, Failure, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.callback<ChildProcess, Failure>((resume) => {
      let child: ChildProcess;
      try {
        child = start(program, args, options);
      } catch (error) {
        resume(Effect.fail(failure(messageOf(error), error)));
        return;
      }
      child.once("spawn", () => resume(Effect.succeed(child)));
      child.once("error", (error) => resume(Effect.fail(failure(error.message, error))));
    }),
    // One that ended by itself may have left something running on purpose, as a browser it opened.
    (child) => (child.exitCode === null && child.signalCode === null ? Effect.promise(() => killTree(child)) : Effect.void),
  );

/** How long after a program has ended its output is still read. */
const DRAIN_MS = 1_000;

/** Runs a program to its end and keeps what it printed. An exit code is an answer, not a failure; interrupting ends it. */
export const run = (program: string, args: readonly string[], options: RunOptions = {}): Effect.Effect<Output, Failure> =>
  Effect.scoped(
    Effect.gen(function* () {
      const t0 = Date.now();
      const child = yield* startScoped(program, args, {
        ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
        env: childEnv(options.env),
        stdio: [options.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      });
      return yield* Effect.callback<Output, Failure>((resume) => {
        const out: Buffer[] = [];
        const err: Buffer[] = [];
        const file = process.env["M4CODE_TRACE"];
        if (file) {
          const name = `${program.split(/[\\/]/).pop()} ${args.slice(0, 3).join(" ").slice(0, 60)}`;
          const marks = [`spawned ${Date.now() - t0}`];
          const mark = (what: string) => marks.push(`${what} ${Date.now() - t0}`);
          child.stdout?.once("data", () => mark("out"));
          child.stderr?.once("data", () => mark("err"));
          child.once("exit", () => mark("exit"));
          const slow = setTimeout(() => {
            const list = spawn("powershell.exe", ["-NoProfile", "-Command", "Get-CimInstance Win32_Process | ? { $_.Name -match 'gh|git|node|conhost|MsMpEng|cred|ssh' } | % { '{0} {1} {2} cpu={3} {4}' -f $_.ProcessId,$_.ParentProcessId,$_.Name,(($_.KernelModeTime+$_.UserModeTime)/1e7),$_.CommandLine }"], { windowsHide: true });
            let text = "";
            list.stdout.on("data", (d) => (text += d));
            list.on("close", () => appendFileSync(file, `SLOW pid ${child.pid} ${name} ${marks.join(", ")} now ${Date.now() - t0}\n${text.split("\n").map((l) => l.slice(0, 220)).join("\n")}\n`));
          }, 8_000);
          child.once("close", () => {
            clearTimeout(slow);
            appendFileSync(file, `run ${name} pid ${child.pid} ${marks.join(", ")}, close ${Date.now() - t0}\n`);
          });
        }
        child.stdout?.on("data", (chunk: Buffer) => out.push(chunk));
        child.stderr?.on("data", (chunk: Buffer) => err.push(chunk));
        child.once("error", (error) => resume(Effect.fail(failure(error.message, error))));
        let drain: NodeJS.Timeout | undefined;
        const ended = (code: number | null) => {
          clearTimeout(drain);
          child.stdout?.destroy();
          child.stderr?.destroy();
          resume(Effect.succeed({ code, stdout: Buffer.concat(out), stderr: Buffer.concat(err).toString("utf8") }));
        };
        child.once("close", ended);
        // "close" waits until nothing holds the pipes, and a background process the program left behind may hold them
        // for ever. `setImmediate` lets a loop that was busy read what is there before they are let go.
        child.once("exit", (code) => (drain = setTimeout(() => setImmediate(ended, code), DRAIN_MS)));
        if (options.input !== undefined) {
          // A program may exit without reading its input; its exit code says what happened.
          child.stdin?.on("error", () => undefined);
          child.stdin?.end(options.input);
        }
      });
    }),
  );
