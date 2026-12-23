import { statSync } from "node:fs";
import { readdir, readFile, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";

import { Clock, Effect, Queue, type Scope } from "effect";

import type { AttachedGithub } from "@/protocol/AttachedGithub";
import type { GithubRepoRef } from "@/protocol/GithubRepoRef";
import type { GithubState } from "@/protocol/GithubState";

import { at, text } from "../base/json.ts";
import { safeFileStem } from "../datadir.ts";
import { gitMaybe } from "../git/exec.ts";
import type { Host } from "../host.ts";
import { pathKey } from "../platform/paths.ts";
import type { GithubSupport } from "../session/ports.ts";
import { publishClose } from "../threads/end.ts";
import { isRepoName, mentions, target } from "./activity.ts";
import * as cli from "./cli.ts";

export const CLEANUP =
  "All GitHub issues and pull requests attached to this session are closed or merged. m4code will close this session after your turn. Clean up temporary files and processes you created for this task. Preserve user work and uncommitted changes. Do not push, delete branches or remove worktrees. Summarize any leftovers.";
/** How often the MCP attach folder is drained. */
const PICKUP_TICK = 500;
/** Between full refreshes when every attached item already has a title and state. */
const REFRESH_EVERY = 120_000;
/** Between retries while some item still has no answer from GitHub; doubles on each failed pass up to `REFRESH_EVERY`. */
const RETRY_EVERY = 15_000;
export const retryWait = (failures: number): number => Math.min(RETRY_EVERY * 2 ** Math.min(failures, 4), REFRESH_EVERY);
export interface Answer {
  readonly id: string;
  readonly repo: string | null;
  readonly pull: boolean;
  readonly number: number;
  readonly title: string;
  readonly state: GithubState;
}
/** GitHub's title and state for one item, or null when `gh` cannot say. */
export type Lookup = (cwd: string, repo: string | null, number: number) => Effect.Effect<readonly [string, GithubState] | null>;
export interface AttachedNeeds {
  readonly sendCleanup: (id: string, prompt: string) => void;
  readonly lookup?: Lookup;
  /** A `gh` for a folder, or null where it is not installed. */
  readonly gh?: (cwd: string) => Effect.Effect<cli.Gh | null>;
  /** Test and demo hosts run a fake agent and must not start `gh`. */
  readonly fakeAgent?: boolean;
}
export interface AttachedGithubService extends GithubSupport {
  readonly start: Effect.Effect<void, never, Scope.Scope>;
  readonly drain: Effect.Effect<void>;
  readonly applyAnswers: (answers: readonly Answer[], ready: readonly string[]) => void;
}

const localSlug = (cwd: string): Effect.Effect<string | null> =>
  Effect.gen(function* () {
    const raw = yield* gitMaybe(cwd, ["config", "--get-regexp", "^remote\\..*\\.url$"]);
    const lines = raw?.trim().split(/\r?\n/).filter(Boolean) ?? [];
    if (lines.length !== 1) return null;
    const url = lines[0]!
      .slice(lines[0]!.indexOf(" ") + 1)
      .replace(/\/$/, "")
      .replace(/\.git$/, "");
    for (const prefix of ["https://github.com/", "git@github.com:", "ssh://git@github.com/"])
      if (url.startsWith(prefix)) {
        const slug = url.slice(prefix.length);
        if (isRepoName(slug)) return slug;
      }
    return null;
  });

const installedGh = (cwd: string): Effect.Effect<cli.Gh | null> =>
  Effect.map(cli.locate, (exe) => (exe === null ? null : cli.gh(exe, cwd)));

/** The real lookup for one pass over the sessions: which repository a folder is, is asked once per folder. */
function ghLookup(open: (cwd: string) => Effect.Effect<cli.Gh | null>): Lookup {
  const folders = new Map<string, GithubRepoRef | null>();
  return (cwd, named, number) =>
    Effect.gen(function* () {
      const gh = yield* open(cwd);
      if (gh === null) return null;
      let repo = named === null ? folders.get(cwd) : cli.onGithub(named);
      if (repo === undefined) {
        repo = yield* cli.repository(gh).pipe(Effect.orElseSucceed(() => null));
        folders.set(cwd, repo);
      }
      if (repo === null) return null;
      // An attached `owner/name` is on github.com; the folder's own repository may be on an Enterprise host.
      return yield* cli.itemStatus({ ...gh, host: repo.host }, repo, number).pipe(Effect.orElseSucceed(() => null));
    });
}

export function createAttachedGithub(host: Host, needs: AttachedNeeds): AttachedGithubService {
  const wake = Effect.runSync(Queue.sliding<void>(1));
  const refresh = () => {
    Queue.offerUnsafe(wake, undefined);
  };
  const attach = (id: string, cwd: string, item: AttachedGithub, commandFolder: string | null) =>
    host.fork(
      Effect.gen(function* () {
        const local = yield* localSlug(cwd);
        if (item.repo !== undefined && local?.toLowerCase() === item.repo.toLowerCase()) {
          const { repo: _repo, ...rest } = item;
          item = rest;
        } else if (item.repo === undefined && commandFolder !== null && pathKey(resolve(cwd, commandFolder)) !== pathKey(cwd)) {
          const other = yield* localSlug(resolve(cwd, commandFolder));
          if (other === null) return;
          if (local?.toLowerCase() !== other.toLowerCase()) item = { ...item, repo: other };
        }
        host.live.attachGithub(id, item);
        refresh();
      }),
    );
  const applyAnswers = (answers: readonly Answer[], ready: readonly string[]): void => {
    const settled = new Map<string, Answer[]>();
    for (const a of answers) {
      host.live.setGithubStatus(a.id, a.repo, a.pull, a.number, a.title, a.state);
      if (a.state === "closed" || a.state === "merged") {
        const all = settled.get(a.id) ?? [];
        all.push(a);
        settled.set(a.id, all);
      }
    }
    if (!host.settings.current.auto_close_github) return;
    for (const [id, checked] of settled) {
      const items = host.db.attachedGithub(id);
      if (
        items.length === 0 ||
        !items.every((item) =>
          checked.some((a) => a.repo === (item.repo ?? null) && a.pull === item.pull && a.number === item.number),
        )
      )
        continue;
      if (host.presence.isViewed(id)) {
        host.presence.deferGithub(id);
        continue;
      }
      const phase = host.db.githubCleanup(id);
      if ((phase === null || phase === "pending") && host.db.advanceCleanup(id, phase, "pending")) needs.sendCleanup(id, CLEANUP);
      else if (phase === "ready" && ready.includes(id) && host.db.advanceCleanup(id, "ready", "done"))
        publishClose(host, id, true);
    }
  };
  const drain = Effect.promise(async () => {
    const dir = join(host.data, "attach");
    const files = (await readdir(dir).catch(() => [] as string[])).filter((name) => name.endsWith(".jsonl"));
    if (files.length === 0) return;
    const threads = host.db.threads();
    // Named `<record>.<unique>.jsonl`; record ids never contain a dot.
    for (const name of files.sort()) {
      const stem = name.slice(0, -6).split(".")[0];
      const thread = threads.find((t) => safeFileStem(t.id) === stem);
      const path = join(dir, name);
      const body = await readFile(path, "utf8").catch(() => null);
      if (body === null) continue;
      await unlink(path).catch(() => undefined);
      if (thread === undefined) continue;
      for (const line of body.split(/\r?\n/)) {
        let value: unknown;
        try {
          value = JSON.parse(line);
        } catch {
          continue;
        }
        const link = text(at(value, "link"));
        const unlink = text(at(value, "unlink"));
        if (link !== null) host.live.link(thread.id, link);
        else if (unlink !== null) host.live.unlink(thread.id, unlink);
      }
    }
  });
  const hasFolder = (cwd: string) => {
    try {
      return statSync(cwd).isDirectory();
    } catch {
      return false;
    }
  };

  // What the loop remembers between passes.
  let last: number | null = null;
  let failures = 0;
  let pending = 0;

  const pass = (woken: boolean) =>
    Effect.gen(function* () {
      yield* drain;
      if (needs.fakeAgent === true) return;
      const recheck = host.presence.takeGithubRecheck();
      const tracked = host.db.threadsWithAttachedGithub().filter(([, cwd, items]) => items.length > 0 && hasFolder(cwd));
      if (tracked.length === 0) {
        pending = 0;
        return;
      }
      // A live tool can attach directly, even while the previous lookup is backing off.
      const unanswered = tracked.flatMap(([, , items]) => items).filter((a) => a.state === undefined).length;
      const now = yield* Clock.currentTimeMillis;
      const due = unanswered > pending || last === null || now - last >= (unanswered > 0 ? retryWait(failures) : REFRESH_EVERY);
      pending = unanswered;
      if (!due && !woken && recheck.size === 0) return;
      // Only a lookup started after cleanup can authorize closing.
      const ready = tracked.filter(([id]) => host.db.githubCleanup(id) === "ready").map(([id]) => id);
      if (due) last = now;
      const lookup = needs.lookup ?? ghLookup(needs.gh ?? installedGh);
      const answers: Answer[] = [];
      for (const [id, cwd, items] of tracked) {
        if (!due && !ready.includes(id) && !recheck.has(id)) continue;
        for (const { repo = null, pull, number } of items) {
          const found = yield* lookup(cwd, repo, number);
          if (found !== null) answers.push({ id, repo, pull, number, title: found[0], state: found[1] });
        }
      }
      applyAnswers(answers, ready);
      if (!due) return;
      const stillUnanswered = host.db
        .threadsWithAttachedGithub()
        .some(([, cwd, items]) => hasFolder(cwd) && items.some((a) => a.state === undefined));
      failures = stillUnanswered ? failures + 1 : 0;
    });

  const start = Effect.gen(function* () {
    let woken = false;
    for (;;) {
      // One broken pass must not stop the titles and states from ever being read again.
      yield* pass(woken).pipe(Effect.catchCause((cause) => Effect.logError("refreshing GitHub items failed", cause)));
      woken = yield* Effect.race(Effect.as(Effect.sleep(PICKUP_TICK), false), Effect.as(Queue.take(wake), true));
    }
  }).pipe(Effect.forkScoped, Effect.asVoid);
  return {
    start,
    drain,
    applyAnswers,
    refresh,
    isViewed: (id) => host.presence.isViewed(id),
    defer: (id) => host.presence.deferGithub(id),
    observe: (id, cwd, entry, commandFolder) => {
      if (
        !("Tool" in entry) ||
        entry.Tool.status !== "Done" ||
        (entry.Tool.details?.exit_code != null && entry.Tool.details.exit_code !== 0) ||
        host.settings.current.m4code_tools_off.includes("github")
      )
        return;
      const item = target(entry.Tool);
      if (item !== null) attach(id, cwd, item, commandFolder);
    },
    mentions: (id, cwd, value) => {
      if (!host.settings.current.m4code_tools_off.includes("github"))
        for (const item of mentions(value)) attach(id, cwd, item, null);
    },
  };
}
