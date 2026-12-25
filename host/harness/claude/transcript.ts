/**
 * Where Claude Code's own `EnterWorktree` and `ExitWorktree` took a session. Claude Code writes a `worktree-state`
 * line into the session's transcript whenever it enters or leaves a worktree of its own and restores it on every
 * resume, which wins over the folder `claude` is started in. So a session in one cannot resume elsewhere.
 */
import { statSync } from "node:fs";
import { open, readdir, stat } from "node:fs/promises";
import { join } from "node:path";

import { Effect } from "effect";

import { at, text } from "../../base/json.ts";
import { claudeHome } from "./costly.ts";

/** The transcript of a session, found without knowing Claude's path-encoding scheme. */
export async function findTranscript(home: string, sessionId: string): Promise<string | null> {
  const projects = join(home, "projects");
  for (const folder of await readdir(projects).catch(() => [])) {
    const path = join(projects, folder, `${sessionId}.jsonl`);
    if (await stat(path).then((found) => found.isFile(), () => false)) return path;
  }
  return null;
}

/** What Claude Code's last `worktree-state` line records; `path` is null when it recorded none. */
export type WorktreeState = { readonly entered: true; readonly path: string | null } | { readonly entered: false };

function worktreeState(line: string): WorktreeState | null {
  if (!line.includes('"worktree-state"')) return null;
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return null;
  }
  if (at(value, "type") !== "worktree-state") return null;
  const session = at(value, "worktreeSession");
  if (session === null || session === undefined) return { entered: false };
  return { entered: true, path: text(at(session, "worktreePath")) || null };
}

const CHUNK = 1 << 20;

/** The last `worktree-state` entry written to a transcript, or null when it has none. */
export async function worktreeSessionState(transcript: string): Promise<WorktreeState | null> {
  const file = await open(transcript, "r");
  try {
    let start = (await file.stat()).size;
    /** The end of a line that began before what has been read. */
    let rest: Buffer[] = [];
    // The line repeats every few lines of a transcript, so the last one is nearly always in the final chunk. Each
    // chunk is looked through once: a transcript with no such line is read to its start.
    while (start > 0) {
      const from = Math.max(start - CHUNK, 0);
      const chunk = Buffer.alloc(start - from);
      await file.read(chunk, 0, chunk.length, from);
      start = from;
      const newline = from === 0 ? -1 : chunk.indexOf(10);
      if (from > 0 && newline < 0) {
        rest.unshift(chunk);
        continue;
      }
      const lines = Buffer.concat([chunk.subarray(newline + 1), ...rest]).toString("utf8").split("\n");
      rest = [chunk.subarray(0, newline + 1)];
      for (let line = lines.length - 1; line >= 0; line--) {
        const state = worktreeState(lines[line]!);
        if (state !== null) return state;
      }
    }
    return null;
  } finally {
    await file.close();
  }
}

const stateOf = async (sessionId: string): Promise<WorktreeState | null | "unreadable" | "none"> => {
  const transcript = await findTranscript(claudeHome(), sessionId);
  if (transcript === null) return "none";
  return worktreeSessionState(transcript).catch(() => "unreadable" as const);
};

export const canResumeElsewhere = (sessionId: string): Effect.Effect<boolean> =>
  Effect.promise(async () => {
    const state = await stateOf(sessionId);
    return state === "none" || (state !== "unreadable" && state?.entered !== true);
  });

function isFolder(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

export const followedWorktree = (sessionId: string, mainCheckout: string): Effect.Effect<string | null> =>
  Effect.promise(async () => {
    const state = await stateOf(sessionId);
    if (state === null || state === "none" || state === "unreadable") return null;
    const folder = state.entered ? state.path : mainCheckout;
    return folder !== null && isFolder(folder) ? folder : null;
  });
