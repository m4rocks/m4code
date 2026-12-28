import { statSync } from "node:fs";
import { basename } from "node:path";

import { Effect } from "effect";

import type { QueuedMessage } from "@/protocol/QueuedMessage";
import type { StoredWorktree } from "@/protocol/StoredWorktree";
import type { ThreadSummary } from "@/protocol/ThreadSummary";
import type { WorktreeBase } from "@/protocol/WorktreeBase";
import type { WorktreeLeftovers } from "@/protocol/WorktreeLeftovers";
import type { WorktreeList } from "@/protocol/WorktreeList";
import type { WorktreeSession } from "@/protocol/WorktreeSession";
import type { WorktreeSwitch } from "@/protocol/WorktreeSwitch";

import { refuse, type RpcError } from "../base/errors.ts";
import { v7 } from "../base/uuid.ts";
import { isBusy } from "../core/sessions.ts";
import { dataDir } from "../datadir.ts";
import { createSessionWorktree } from "../git/changes.ts";
import { branches, pruneWorktrees } from "../git/commit.ts";
import { branchIn, detect, folderOf, isMain, mainCheckout, type GitInfo } from "../git/info.ts";
import * as tree from "../git/worktree.ts";
import { generateName } from "../git/worktree-names.ts";
import { notice } from "../harness/thread/entry.ts";
import type { Host, Worktrees } from "../host.ts";
import { isSameOrUnder, pathKey } from "../platform/paths.ts";
import { newMessage } from "./create.ts";
import { turnEnds } from "./end.ts";
import { isClosed } from "./tree.ts";

const failed = <A>(effect: Effect.Effect<A, { readonly message: string }>): Effect.Effect<A, RpcError> =>
  effect.pipe(Effect.mapError((e) => refuse("failed", e.message)));
const directory = (path: string) => {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
};
const sessionOf = (t: ThreadSummary): WorktreeSession => ({ id: t.id, title: t.title, status: t.status });
/** "a.txt and 2 more", for messages that name what would be lost. */
const andMore = (names: readonly string[]) => `${names[0]}${names.length > 1 ? ` and ${names.length - 1} more` : ""}`;
/** The refusal both main-checkout checks in `deleteNamed` give. */
const MAIN_REFUSAL = "The main checkout cannot be deleted. Pass a worktree name from list_worktrees.";
const BUSY = "Wait until the session finishes, then switch.";
/** How long a switch waits for the turn that asked for it: one that never ends must not move a session hours later. */
const SWITCH_PATIENCE_MS = 30 * 60 * 1000;

export interface WorktreeNeeds {
  readonly store?: string;
}
export interface WorktreeService extends Worktrees {
  readonly list: (cwd: string) => Effect.Effect<WorktreeList, RpcError>;
  readonly inspect: (folder: string, main: string | null) => Effect.Effect<WorktreeLeftovers, RpcError>;
  readonly stored: Effect.Effect<StoredWorktree[], RpcError>;
  readonly switch: (id: string, wanted: string, base: WorktreeBase, force: boolean) => Effect.Effect<WorktreeSwitch, RpcError>;
  readonly remove: (folder: string, main: string | null, discard: boolean) => Effect.Effect<string, RpcError>;
  readonly deleteUnlisted: (folder: string) => Effect.Effect<string, RpcError>;
  /** `list_worktrees`, the model's own tool: one line per working tree of the session's repository. */
  readonly describe: (id: string) => Effect.Effect<string, RpcError>;
  /**
   * `switch_worktree`, the model's own tool: checked now, done once the turn that asked for it ends, since the switch
   * stops the agent and the tool's answer has to reach it first. Uncommitted files stay behind, as the model asked.
   */
  readonly switchAfterTurn: (id: string, wanted: string, base: WorktreeBase) => Effect.Effect<string, RpcError>;
  /**
   * `delete_worktree`, the model's own tool: removes a worktree of the session's project by the name `list_worktrees`
   * prints. The main checkout and the worktree this session is in are refused, and so is one holding files that exist
   * nowhere else unless `discard` is true.
   */
  readonly deleteNamed: (id: string, wanted: string, discard: boolean) => Effect.Effect<string, RpcError>;
}

export function createWorktrees(host: Host, needs: WorktreeNeeds = {}): WorktreeService {
  const store = needs.store ?? tree.worktreeStore(dataDir());
  const sessionsIn = (folder: string, git: GitInfo | null) =>
    host.db
      .threads()
      .filter(
        (t) =>
          t.parentId === null &&
          t.closedAt === null &&
          (git === null ? isSameOrUnder(t.cwd, folder) : pathKey(folderOf(git, t.cwd) ?? "") === pathKey(folder)),
      )
      .map(sessionOf);
  const liveIn = (folder: string) =>
    host.db.threads().filter((t) => host.sessions.running(t.id) !== null && isSameOrUnder(t.cwd, folder));
  const busyIn = (folder: string): WorktreeSession | null => {
    const all = host.db.threads();
    const busy = liveIn(folder)
      .filter((t) => isBusy(t.status) && !isClosed(all, t))
      .sort((a, b) => b.lastActivity - a.lastActivity)[0];
    return busy === undefined ? null : sessionOf(busy);
  };
  const vacate = (folder: string) =>
    Effect.gen(function* () {
      const busy = busyIn(folder);
      if (busy !== null)
        return yield* refuse(
          "conflict",
          `“${busy.title}” is in ${basename(folder)}. Switch it to another worktree, or stop it, first.`,
        );
      if (
        !(yield* host.sessions.stop(
          liveIn(folder).map((t) => t.id),
          5_000,
        ))
      )
        return yield* refuse("conflict", "A session in this worktree did not stop. Try again in a moment.");
    });
  const mainOf = (folder: string, named: string | null) =>
    Effect.gen(function* () {
      if (named !== null) return named;
      const git = yield* detect(folder);
      if (git === null) return yield* refuse("failed", `${folder} is not in a git repository.`);
      return mainCheckout(git);
    });
  const plan = (cwd: string, raw: string) =>
    Effect.gen(function* () {
      const git = yield* detect(cwd);
      if (git === null)
        return yield* refuse("failed", "This session's folder is not in a git repository, so it has no worktrees.");
      const from = folderOf(git, cwd) ?? cwd;
      const wanted = raw.trim();
      const listed = wanted === "" ? undefined : tree.folders(git).find((folder) => pathKey(folder) === pathKey(wanted));
      let target: tree.Target;
      if (listed !== undefined) {
        if (pathKey(listed) === pathKey(from)) return yield* refuse("failed", "This session is already in that worktree.");
        target = { folder: listed, new: false };
      } else if (wanted === "") {
        const main = yield* tree
          .source(git)
          .pipe(Effect.mapError((e) => refuse("failed", `A new worktree can't be made: the project ${e.message}.`)));
        target = {
          folder: tree.folder(store, main, generateName(BigInt(`0x${v7().replaceAll("-", "")}`), tree.nameTaken(store, main))),
          new: true,
        };
      } else target = yield* failed(tree.resolveTarget(store, git, cwd, wanted));
      return { git, from, target };
    });
  const startIn: Worktrees["startIn"] = (cwd, wanted, base) =>
    Effect.gen(function* () {
      const p = yield* plan(cwd, wanted);
      if (p.target.new)
        yield* tree
          .add(mainCheckout(p.git), p.target.folder, base)
          .pipe(Effect.mapError((e) => refuse("failed", `Couldn't make the worktree: ${e.message.trim()}`)));
      return p.target.folder;
    });
  const switchTo = (id: string, wanted: string, base: WorktreeBase, force: boolean): Effect.Effect<WorktreeSwitch, RpcError> =>
    host.places.of(id).withPermit(
      Effect.gen(function* () {
        const thread = host.db.thread(id);
        if (thread === null) return yield* refuse("not_found", "No such thread.");
        if (isBusy(thread.status)) return yield* refuse("conflict", BUSY);
        const p = yield* plan(thread.cwd, wanted);
        const uncommitted = yield* tree.uncommitted(p.from).pipe(Effect.orElseSucceed(() => 0));
        if (uncommitted > 0 && !force)
          return { kind: "uncommitted", files: uncommitted, from: tree.label(p.git, p.from) ?? basename(p.from) };
        const main = mainCheckout(p.git);
        if (p.target.new)
          yield* tree
            .add(main, p.target.folder, base)
            .pipe(Effect.mapError((e) => refuse("failed", `Couldn't make the worktree: ${e.message.trim()}`)));
        const sessionId = host.db.sessionId(id);
        const canResume = sessionId === null || (yield* host.adapter(thread.harness).worktree.canResume(sessionId));
        const current = host.db.thread(id);
        if (current !== null && isBusy(current.status)) return yield* refuse("conflict", BUSY);
        const wasRunning = host.sessions.running(id) !== null;
        if (!(yield* host.sessions.stop([id], 5_000)))
          return yield* refuse("conflict", "The running session did not stop. Try again in a moment.");
        const folder = p.target.folder;
        const mainTarget = pathKey(folder) === pathKey(main);
        host.db.setFolder(id, folder, mainTarget ? null : folder);
        if (!canResume && sessionId !== null) {
          host.db.setSessionId(id, null);
          host.db.updateThreadMeta(id, (meta) => {
            meta["seedHistory"] = host.db.entryCount(id) > 0;
          });
        }
        const label = mainTarget ? "main checkout" : basename(folder);
        const branch = (yield* detect(folder))?.branch ?? null;
        const made = p.target.new ? "a new worktree" : "worktree";
        const text = mainTarget
          ? `Moved from ${tree.label(p.git, p.from) ?? basename(p.from)} back to the main checkout.`
          : `Moved into ${made} ${label}${branch === null ? "" : `, on branch ${branch}`}.`;
        host.live.appendEntries(id, [{ WorkspaceBoundary: p.from }, notice(text, false)]);
        host.live.publishRow(id);
        if (wasRunning) host.sessions.start(id);
        return { kind: "switched", folder, label };
      }),
    );
  const remove = (
    folder: string,
    named: string | null,
    discard: boolean,
    pullMerged?: boolean,
  ): Effect.Effect<string, RpcError> =>
    Effect.gen(function* () {
      yield* vacate(folder);
      const main = yield* mainOf(folder, named);
      let message: string;
      if (!directory(folder)) {
        yield* failed(pruneWorktrees(main));
        message = `Removed the missing worktree ${basename(folder)}.`;
      } else {
        if (pullMerged !== undefined) {
          if (
            !(yield* failed(tree.merged(main, folder, pullMerged))) ||
            (yield* failed(tree.ignoredOnlyHere(main, folder))).length > 0
          )
            return yield* refuse("failed", "something in it changed.");
          discard = (yield* failed(tree.leftovers(folder))).files > 0;
        }
        message = yield* failed(tree.remove(store, main, folder, discard, 3_000));
      }
      for (const t of host.db.threads().filter((t) => isSameOrUnder(t.cwd, folder))) {
        host.db.setFolder(t.id, main, null);
        host.live.publishRow(t.id);
      }
      return message;
    });
  const list = (cwd: string): Effect.Effect<WorktreeList, RpcError> =>
    Effect.gen(function* () {
      const git = yield* detect(cwd);
      if (git === null) return yield* refuse("failed", `${cwd} is not in a git repository.`);
      const main = mainCheckout(git);
      const here = folderOf(git, cwd);
      const worktrees = tree
        .folders(git)
        .map((folder) => ({
          folder,
          label: tree.label(git, folder) ?? basename(folder),
          branch: branchIn(git, folder),
          main: isMain(git, folder),
          current: here !== null && pathKey(here) === pathKey(folder),
          missing: !directory(folder),
          createdByM4code: tree.createdByM4code(store, main, folder),
          sessions: sessionsIn(folder, git),
        }));
      const all = yield* branches(main).pipe(Effect.orElseSucceed(() => null));
      for (const folder of all?.worktreePaths ?? []) {
        if (worktrees.some((w) => pathKey(w.folder) === pathKey(folder))) continue;
        worktrees.push({
          folder,
          label: basename(folder),
          branch: all?.elsewhere.find((w) => pathKey(w.folder) === pathKey(folder))?.branch ?? null,
          main: false,
          current: false,
          missing: !directory(folder),
          createdByM4code: tree.inStore(store, main, folder),
          sessions: sessionsIn(folder, null),
        });
      }
      const cannotCreate = yield* tree
        .source(git)
        .pipe(Effect.match({ onSuccess: () => null, onFailure: (e) => `A worktree can't be made: the project ${e.message}.` }));
      return {
        mainCheckout: main,
        worktrees,
        cannotCreate,
        suggestedName: generateName(BigInt(`0x${v7().replaceAll("-", "")}`), tree.nameTaken(store, main)),
      };
    });
  const removeIfMerged: Worktrees["removeIfMerged"] = (id) =>
    Effect.gen(function* () {
      if (!host.settings.current.remove_merged_worktrees) return;
      const thread = host.db.thread(id);
      if (thread === null) return;
      const git = yield* detect(thread.cwd);
      if (git === null) return;
      const main = mainCheckout(git);
      const folder = folderOf(git, thread.cwd) ?? thread.cwd;
      const pullMerged = host.db.attachedGithub(id).some((a) => a.pull && a.repo === undefined && a.state === "merged");
      if (isMain(git, folder) || !tree.createdByM4code(store, main, folder) || !(yield* tree.merged(main, folder, pullMerged)))
        return;
      const ignored = yield* tree.ignoredOnlyHere(main, folder);
      if (
        host.db.threads().some((t) => t.id !== id && t.parentId === null && t.closedAt === null && isSameOrUnder(t.cwd, folder))
      )
        return;
      const current = host.db.thread(id);
      if (current === null || current.closedAt === null || current.cwd !== thread.cwd) return;
      let text: string;
      if (ignored.length > 0)
        text = `Closed with its changes merged. Kept the worktree ${basename(folder)}: git ignores files in it that exist nowhere else (${andMore(ignored)}).`;
      else
        text = yield* remove(folder, main, false, pullMerged).pipe(
          Effect.match({
            onSuccess: (message) => `Closed with its changes merged. ${message}`,
            onFailure: (e) => `Couldn't remove the merged worktree: ${e.message}`,
          }),
        );
      host.live.appendEntries(id, [notice(text, false)]);
      host.live.publishRow(id);
    }).pipe(Effect.catch(() => Effect.void));
  const describe: WorktreeService["describe"] = (id) =>
    Effect.gen(function* () {
      const thread = host.db.thread(id);
      if (thread === null) return yield* refuse("failed", "m4code doesn't know this session.");
      const found = yield* list(thread.cwd);
      const lines = found.worktrees.map((w) => {
        const name = w.main ? "main" : w.label;
        const branch = w.branch === null ? "" : ` · branch ${w.branch}`;
        const here = w.current ? " · this session is here" : "";
        const missing = w.missing ? " · folder missing" : "";
        const others = w.sessions.filter((session) => session.id !== id).length;
        const busy = others === 0 ? "" : others === 1 ? " · 1 other session" : ` · ${others} other sessions`;
        return `- ${name}${branch}${here}${missing}${busy} · ${w.folder}`;
      });
      const create =
        found.cannotCreate ??
        `Pass one of these names, \`main\`, or a new name such as ${found.suggestedName} to switch_worktree.`;
      return `${lines.join("\n")}\n${create}`;
    });
  const switchAfterTurn: WorktreeService["switchAfterTurn"] = (id, wanted, base) =>
    Effect.gen(function* () {
      const thread = host.db.thread(id);
      if (thread === null) return yield* refuse("failed", "m4code doesn't know this session.");
      const { git, target } = yield* plan(thread.cwd, wanted);
      const name = pathKey(target.folder) === pathKey(mainCheckout(git)) ? "the main checkout" : basename(target.folder);
      // An existing worktree goes by its folder, while a new one keeps the typed name so that switching creates it.
      const to = target.new ? wanted.trim() : target.folder;
      const release = (message: QueuedMessage | null) => {
        if (!host.sessions.running(id)?.send({ type: "release", message })) host.holds.release(id);
      };
      // Nothing queued may start in the old folder between this turn and the switch.
      host.holds.hold(id);
      host.fork(
        Effect.gen(function* () {
          if (!(yield* turnEnds(host, id, SWITCH_PATIENCE_MS, 500))) return release(null);
          // If the user closed or deleted the session while the turn was finishing, do not move or reopen it.
          const latest = host.db.thread(id);
          if (latest === null || latest.closedAt !== null) return release(null);
          const switched = yield* switchTo(id, to, base, true);
          if (switched.kind !== "switched") return release(null);
          // Recheck after switchTo in case the user closed or deleted the session while git/shutdown was running.
          const afterSwitch = host.db.thread(id);
          if (afterSwitch === null || afterSwitch.closedAt !== null) return release(null);
          // The agent ended its turn only so that the move could happen; it carries on in the new folder.
          const words = `[m4code notice] This session now works in ${switched.label} (${switched.folder}). Continue the task where you left off.`;
          if (!host.sessions.start(id).send({ type: "release", message: newMessage(words) })) host.holds.release(id);
        }).pipe(
          Effect.catch((error) =>
            Effect.sync(() => {
              host.sessions.addNotice(id, `Couldn't switch worktrees: ${error.message}`);
              host.live.publishRow(id);
              release(null);
            }),
          ),
        ),
      );
      const made = target.new ? "makes the worktree and " : "";
      return `m4code ${made}moves this session to ${name} as soon as your turn ends, so end your turn now: reply in one line and make no more tool calls. m4code then restarts you there with a message to continue, so you keep working on the task in the new folder.`;
    });
  const deleteNamed: WorktreeService["deleteNamed"] = (id, wanted, discard) =>
    Effect.gen(function* () {
      const thread = host.db.thread(id);
      if (thread === null) return yield* refuse("failed", "m4code doesn't know this session.");
      const git = yield* detect(thread.cwd);
      if (git === null)
        return yield* refuse("failed", "This session's folder is not in a git repository, so it has no worktrees.");
      const name = wanted.trim();
      const main = mainCheckout(git);
      if (name === "" || name.toLowerCase() === "main") return yield* refuse("failed", MAIN_REFUSAL);
      // By folder name, as list_worktrees prints it, or by the folder path itself. The main checkout answers to its
      // own name and path too, so refusing it says so rather than "no worktree called".
      const matches = tree.folders(git).filter((f) => basename(f) === name || pathKey(f) === pathKey(name));
      if (matches.length === 0)
        return yield* refuse("failed", `No worktree called “${name}”. Pass one list_worktrees prints.`);
      if (matches.length > 1)
        return yield* refuse(
          "failed",
          `More than one worktree is called “${name}”: ${matches.join(", ")}. Pass the full folder path of the one to delete.`,
        );
      const folder = matches[0]!;
      if (pathKey(folder) === pathKey(main)) return yield* refuse("failed", MAIN_REFUSAL);
      const here = folderOf(git, thread.cwd);
      if (here !== null && pathKey(here) === pathKey(folder))
        return yield* refuse("failed", "This session is in that worktree. Switch to another one first, then delete it.");
      // Another worktree inside this one would go with it, uncommitted work and all.
      const nested = tree.folders(git).filter((f) => pathKey(f) !== pathKey(folder) && isSameOrUnder(f, folder));
      if (nested.length > 0)
        return yield* refuse("failed", `${basename(folder)} holds another worktree: ${nested.join(", ")}. Delete that one first.`);
      if (directory(folder)) {
        // Commits no ref contains would be lost with a detached HEAD; `discard` covers files, not commits.
        const stranded = yield* failed(tree.unreachable(folder));
        if (stranded > 0)
          return yield* refuse(
            "failed",
            `${basename(folder)} has ${stranded} ${stranded === 1 ? "commit" : "commits"} on no branch. Commit them to a branch first, then delete the worktree.`,
          );
        if (!discard) {
          const left = yield* failed(tree.leftovers(folder));
          const ignored = yield* failed(tree.ignoredOnlyHere(main, folder));
          const held = [
            ...(left.files > 0 ? [`${left.files} uncommitted ${left.files === 1 ? "file" : "files"}`] : []),
            ...(ignored.length > 0 ? [`ignored files that exist nowhere else (${andMore(ignored)})`] : []),
          ];
          if (held.length > 0)
            return yield* refuse(
              "failed",
              `${basename(folder)} has ${held.join(" and ")}. Tell the user what would be lost and pass discard: true only if they agree, or move the files out first.`,
            );
        }
      }
      return yield* remove(folder, main, discard);
    });
  return {
    startIn,
    describe,
    switchAfterTurn,
    deleteNamed,
    switch: switchTo,
    list,
    remove,
    removeIfMerged,
    create: (main, id) => failed(createSessionWorktree(store, main, id)),
    inspect: (folder, named) =>
      Effect.gen(function* () {
        const main = yield* mainOf(folder, named);
        const left = directory(folder) ? yield* failed(tree.leftovers(folder)) : { files: 0, unpushed: 0 };
        return { folder, ...left, createdByM4code: tree.createdByM4code(store, main, folder), running: busyIn(folder) };
      }),
    stored: Effect.gen(function* () {
      const found = yield* tree.stored(store);
      const results: StoredWorktree[] = [];
      for (const f of found)
        results.push({
          name: basename(f.folder),
          folder: f.folder,
          mainCheckout: f.mainCheckout,
          branch: f.mainCheckout === null ? null : ((yield* detect(f.folder))?.branch ?? null),
          sessions: sessionsIn(f.folder, null),
        });
      return results;
    }),
    deleteUnlisted: (folder) => Effect.andThen(vacate(folder), failed(tree.deleteUnlisted(store, folder))),
  };
}
