/** The `git` program: how every read and write of a repository that is not a small file under `.git` is done. */
import { existsSync } from "node:fs";

import { Effect } from "effect";

import { type Failure, failure } from "../base/errors.ts";
import { type Output, run } from "../platform/command.ts";
import { findExecutable } from "../platform/find.ts";

export interface GitOptions {
  readonly input?: string | Uint8Array;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

/** No terminal can answer a prompt and no one reads a pager, so git fails rather than hangs. Reads take no lock: an
 * agent may be running git in the same folder. */
export const GIT_ENV = {
  GIT_TERMINAL_PROMPT: "0",
  GIT_OPTIONAL_LOCKS: "0",
  GIT_PAGER: "cat",
  GIT_EDITOR: "true",
  GIT_SEQUENCE_EDITOR: "true",
} as const;

const missing = () => failure("could not run git: program not found");

function commandName(args: readonly string[]): string {
  for (let at = 0; at < args.length; at++) {
    const arg = args[at]!;
    if (["-c", "-C", "--git-dir", "--work-tree", "--namespace", "--config-env"].includes(arg)) { at++; continue; }
    if (!arg.startsWith("-")) return arg;
  }
  return args[0] ?? "";
}

/** git by its full path. Looked up in PATH only: a bare name would let a `git.exe` in the folder run on Windows. */
export const gitProgram: Effect.Effect<string, Failure> = Effect.suspend(() => {
  // Searching PATH for every command costs as much as a small command, so the answer is kept while it holds.
  if (known && known.searched === process.env["PATH"] && existsSync(known.program)) return Effect.succeed(known.program);
  return Effect.flatMap(findExecutable("git"), (program) => {
    if (program === null) return Effect.fail(missing());
    known = { program, searched: process.env["PATH"] };
    return Effect.succeed(program);
  });
});

let known: { program: string; searched: string | undefined } | null = null;

/** The exit code Windows gives a program it could not load, before the program ran at all (STATUS_DLL_INIT_FAILED). */
const STATUS_DLL_INIT_FAILED = 0xc0000142;
/** How many times a git Windows failed to load is started, and how long to wait between tries. */
const STARTUP_TRIES = 3;
const STARTUP_RETRY_MS = 50;

/** Whether Windows failed to load git before it ran: nothing changed, so starting it again is safe. */
const unstarted = (out: Output, windows: boolean): boolean =>
  windows && out.code === STATUS_DLL_INIT_FAILED && out.stdout.length === 0 && out.stderr.trim() === "";

/** Runs git, trying again when Windows failed to initialize it before any of it ran. */
export const retryStartup = (
  attempt: Effect.Effect<Output, Failure>,
  windows: boolean = process.platform === "win32",
): Effect.Effect<Output, Failure> => {
  const tries = (left: number): Effect.Effect<Output, Failure> =>
    attempt.pipe(
      Effect.flatMap((out) =>
        left > 0 && unstarted(out, windows)
          ? Effect.andThen(Effect.sleep(STARTUP_RETRY_MS), tries(left - 1))
          : Effect.succeed(out),
      ),
    );
  return tries(STARTUP_TRIES - 1);
};

/** What git printed and how it ended. Fails only when it could not run. */
export const gitOutput = (cwd: string, args: readonly string[], options: GitOptions = {}): Effect.Effect<Output, Failure> =>
  Effect.flatMap(gitProgram, (program) =>
    retryStartup(
      run(program, args, {
        cwd,
        env: { ...GIT_ENV, ...options.env },
        ...(options.input === undefined ? {} : { input: options.input }),
      }).pipe(Effect.mapError((error) => failure(`could not run git: ${error.message}`, error))),
    ),
  );

/** Why git failed, in its own words, or by how it ended when it said nothing, as a git that crashed does. */
const failed = (args: readonly string[], out: Output, words: string): Failure =>
  failure(`git ${commandName(args)} failed: ${words.trim() || `it said nothing and ended with ${out.code ?? "no exit code"}`}`);

/** git's output, as text. */
export const git = (cwd: string, args: readonly string[], options: GitOptions = {}): Effect.Effect<string, Failure> =>
  Effect.flatMap(gitOutput(cwd, args, options), (out) => {
    if (out.code === 0) return Effect.succeed(out.stdout.toString("utf8"));
    return Effect.fail(failed(args, out, out.stderr.trim() === "" ? out.stdout.toString("utf8") : out.stderr));
  });

/** git's output as the bytes it wrote. */
export const gitBytes = (cwd: string, args: readonly string[], options: GitOptions = {}): Effect.Effect<Buffer, Failure> =>
  Effect.flatMap(gitOutput(cwd, args, options), (out) =>
    out.code === 0 ? Effect.succeed(out.stdout) : Effect.fail(failed(args, out, out.stderr)),
  );

/** Whether the command succeeded; false too when git cannot run. */
export const gitSucceeds = (cwd: string, args: readonly string[], options: GitOptions = {}): Effect.Effect<boolean> =>
  gitOutput(cwd, args, options).pipe(
    Effect.map((out) => out.code === 0),
    Effect.orElseSucceed(() => false),
  );

/** git's output, or null when it failed. */
export const gitMaybe = (cwd: string, args: readonly string[], options: GitOptions = {}): Effect.Effect<string | null> =>
  git(cwd, args, options).pipe(Effect.orElseSucceed(() => null));

/**
 * The objects `specs` name, in their order, from one `cat-file` process. Null for what git does not have there. A spec
 * holding a line break cannot go through its line protocol and is read on its own.
 */
export const readBlobs = (
  cwd: string,
  specs: readonly string[],
  options: GitOptions = {},
): Effect.Effect<readonly (Buffer | null)[], Failure> =>
  Effect.gen(function* () {
    const plain = specs.filter((spec) => !spec.includes("\n"));
    const found = new Map<string, Buffer | null>();
    if (plain.length > 0) {
      const out = yield* gitBytes(cwd, ["cat-file", "--batch"], { ...options, input: plain.map((spec) => `${spec}\n`).join("") });
      let at = 0;
      for (const spec of plain) {
        const end = out.indexOf(10, at);
        if (end < 0) return yield* failure("git cat-file failed: its answer was cut short");
        const header = out.toString("utf8", at, end);
        at = end + 1;
        const size = /^[0-9a-f]+ ([a-z]+) (\d+)$/.exec(header);
        if (!size) {
          found.set(spec, null);
          continue;
        }
        const length = Number(size[2]);
        found.set(spec, size[1] === "blob" ? out.subarray(at, at + length) : null);
        at += length + 1;
      }
    }
    for (const spec of specs) {
      if (!spec.includes("\n")) continue;
      const out = yield* gitOutput(cwd, ["cat-file", "blob", spec], options);
      found.set(spec, out.code === 0 ? out.stdout : null);
    }
    return specs.map((spec) => found.get(spec) ?? null);
  });
