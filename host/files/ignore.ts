/**
 * What a repository's ignore rules hold back, asked of one `git check-ignore` process that stays open for a whole walk.
 * `--no-index` judges by the rules alone, so a tracked file that matches one counts as ignored too.
 */
import type { ChildProcess } from "node:child_process";
import { isAbsolute, relative, sep } from "node:path";

import { Effect } from "effect";

import { GIT_ENV, gitProgram } from "../git/exec.ts";
import { childEnv, killTree, start } from "../platform/command.ts";

/** Fields `-v -n -z` prints for each path: the rule's file, its line, the pattern, the path. */
const FIELDS = 4;

export interface IgnoreRules {
  readonly workdir: string;
  /** For each path, whether the rules hide it. A path outside the work tree, or one git cannot judge, is not hidden. */
  hidden(paths: readonly string[]): Promise<boolean[]>;
  close(): Promise<void>;
}

interface Checker {
  ask(paths: readonly string[]): Promise<boolean[]>;
  readonly child: ChildProcess;
  readonly closed: Promise<void>;
  dead: boolean;
}

function checker(program: string, workdir: string): Checker {
  const child = start(program, ["check-ignore", "--no-index", "--stdin", "-z", "-v", "-n"], {
    cwd: workdir,
    env: childEnv({ ...GIT_ENV, GIT_FLUSH: "1" }),
    stdio: ["pipe", "pipe", "ignore"],
  });
  let fields: string[] = [];
  let rest = "";
  let waiting: { count: number; done: (answers: boolean[]) => void } | null = null;
  const answer = () => {
    if (!waiting || (!running.dead && fields.length < waiting.count * FIELDS)) return;
    const { count, done } = waiting;
    waiting = null;
    const answers: boolean[] = [];
    for (let i = 0; i < count && (i + 1) * FIELDS <= fields.length; i++) {
      const pattern = fields[i * FIELDS + 2] as string;
      answers.push(pattern !== "" && !pattern.startsWith("!"));
    }
    fields = fields.slice(count * FIELDS);
    done(answers);
  };
  const closed = new Promise<void>((done) => {
    const end = () => {
      running.dead = true;
      answer();
      done();
    };
    child.once("close", end);
    child.once("error", end);
  });
  child.stdin?.on("error", () => undefined);
  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    const parts = (rest + chunk).split("\0");
    rest = parts.pop() as string;
    for (const part of parts) fields.push(part);
    answer();
  });
  const running: Checker = {
    child,
    closed,
    dead: false,
    ask: (paths) =>
      new Promise((done) => {
        waiting = { count: paths.length, done };
        // `./` keeps a name that starts with `:` from being read as pathspec magic.
        child.stdin?.write(paths.map((path) => `./${path}\0`).join(""));
        answer();
      }),
  };
  return running;
}

/** The rules of the repository whose working tree is `workdir`. Without git nothing is hidden. */
export function ignoreRules(workdir: string): IgnoreRules {
  let running: Checker | null = null;
  return {
    workdir,
    async hidden(paths) {
      const answers = paths.map(() => false);
      const asked: { at: number; path: string }[] = [];
      paths.forEach((path, at) => {
        const inside = relative(workdir, path);
        if (inside === "" || inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) return;
        asked.push({ at, path: sep === "\\" ? inside.replaceAll("\\", "/") : inside });
      });
      if (asked.length > 0 && (!running || running.dead)) {
        const program = await Effect.runPromise(gitProgram.pipe(Effect.orElseSucceed(() => null)));
        running = program === null ? null : checker(program, workdir);
      }
      if (running && asked.length > 0) {
        // Should git stop part way, what it did not judge stays shown.
        const found = await running.ask(asked.map((item) => item.path));
        found.forEach((hidden, i) => {
          answers[(asked[i] as { at: number }).at] = hidden;
        });
      }
      return answers;
    },
    async close() {
      const child = running?.child;
      running?.child.stdin?.end();
      await running?.closed;
      running = null;
      if (child !== undefined) await killTree(child);
    },
  };
}
