/** Sessions whose agent may write only in its own project. */
import { mkdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";

import { Effect, type Scope } from "effect";

import type { ThreadSummary } from "@/protocol/ThreadSummary";

import { type Failure, failure, messageOf } from "../base/errors.ts";
import { discover } from "../git/repository.ts";
import type { Host } from "../host.ts";
import { type AgentFiles, blockWrites, type WriteBlock } from "../platform/write-block.ts";

function real(path: string): string {
  const full = resolve(path);
  try {
    return realpathSync.native(full);
  } catch {
    const parent = dirname(full);
    return parent === full ? full : join(real(parent), basename(full));
  }
}

const within = (path: string, folder: string): boolean => {
  const a = process.platform === "win32" ? path.toLowerCase() : path;
  const b = process.platform === "win32" ? folder.toLowerCase() : folder;
  return a === b || a.startsWith(b.endsWith(sep) ? b : `${b}${sep}`);
};

/** Reads `[core] worktree = ...` from a submodule gitdir's config, if present. */
function configuredWorktree(gitDir: string): string | null {
  try {
    const lines = readFileSync(join(gitDir, "config"), "utf8").split(/\r?\n/);
    let inCore = false;
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed.startsWith("[")) {
        inCore = trimmed.toLowerCase() === "[core]";
        continue;
      }
      if (!inCore) continue;
      const match = /^worktree\s*=\s*(.+)$/.exec(trimmed);
      if (match?.[1]) return real(resolve(gitDir, match[1].trim()));
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Only grants a `.git` folder outside the project when that repository itself names this worktree (or encloses it).
 * Otherwise a forged `.git` file or `commondir` inside the project could open another repository on the next start.
 */
function verifiedRepo(folder: string): { readonly repository: string; readonly gitDir: string } | null {
  const repo = discover(folder);
  if (repo === null) return null;
  const projectReal = real(folder);
  const commonReal = real(repo.commonDir);
  const gitReal = real(repo.gitDir);
  if (!repo.linked) {
    if (within(commonReal, projectReal)) return { repository: commonReal, gitDir: gitReal };
    if (repo.workdir !== null) {
      const workdirReal = real(repo.workdir);
      if (within(projectReal, workdirReal)) {
        if (commonReal === real(join(workdirReal, ".git"))) return { repository: commonReal, gitDir: gitReal };
        // A submodule's `.git` file points into `<parent>/.git/modules/<name>`, whose config points back via `core.worktree`.
        if (configuredWorktree(commonReal) === workdirReal) return { repository: commonReal, gitDir: gitReal };
      }
    }
    return null;
  }
  if (within(commonReal, projectReal)) return { repository: commonReal, gitDir: gitReal };
  const worktreesDir = real(join(commonReal, "worktrees"));
  if (!within(gitReal, worktreesDir) || gitReal === worktreesDir || repo.workdir === null) return null;
  const workdirReal = real(repo.workdir);
  if (!within(projectReal, workdirReal)) return null;
  try {
    const back = readFileSync(join(gitReal, "gitdir"), "utf8").trim();
    if (back === "") return null;
    if (real(resolve(gitReal, back)) === real(join(workdirReal, ".git"))) return { repository: commonReal, gitDir: gitReal };
  } catch {
    return null;
  }
  return null;
}

/** The block around one program that works for a session in `folder`. */
export const projectBlock = (host: Pick<Host, "data">, folder: string, files: AgentFiles): Effect.Effect<WriteBlock, Failure, Scope.Scope> =>
  Effect.flatMap(
    Effect.try({
      try: () => {
        // m4code's tools leave their requests here, and can't make the folders from inside.
        for (const name of ["req", "res"]) mkdirSync(join(host.data, "bridge", name), { recursive: true });
        mkdirSync(join(host.data, "attach"), { recursive: true });
        return verifiedRepo(folder);
      },
      catch: (error) => failure(`m4code couldn't keep this session's writes in its project: ${messageOf(error)}`, error),
    }),
    (repo) => blockWrites({ project: folder, repository: repo?.repository ?? null, gitDir: repo?.gitDir ?? null, data: host.data, files }),
  );

/** Turns it on or off for a session and everything that works for it, so that none of them can write where it can't. */
export function setProjectOnly(host: Pick<Host, "db" | "live" | "sessions">, id: string, on: boolean): void {
  const threads = host.db.threads();
  const family = [id];
  for (const parent of family) family.push(...threads.filter((thread) => thread.parentId === parent && !family.includes(thread.id)).map((thread) => thread.id));
  for (const member of family) {
    host.db.setProjectOnly(member, on);
    host.live.publishRow(member);
    host.sessions.tellRunning(member, { type: "setProjectOnly" });
  }
}

/** The session it works for may write only in its project, so it can't be let out on its own. */
export function heldByParent(host: Pick<Host, "db">, thread: ThreadSummary): boolean {
  return thread.parentId !== null && host.db.thread(thread.parentId)?.projectOnly === true;
}
