import { basename } from "node:path";

import { Effect } from "effect";

import type { CreateThread } from "@/protocol/CreateThread";
import type { EntryOrigin } from "@/protocol/EntryOrigin";
import type { Harness } from "@/protocol/Harness";
import type { Permission } from "@/protocol/Permission";
import type { Project } from "@/protocol/Project";
import type { QueuedMessage } from "@/protocol/QueuedMessage";
import type { ThreadSummary } from "@/protocol/ThreadSummary";

import { refuse, type RpcError } from "../base/errors.ts";
import { v7 } from "../base/uuid.ts";
import { newThread } from "../core/sessions.ts";
import { detect, isMain, mainCheckout } from "../git/info.ts";
import { isHiddenPrompt } from "../harness/thread/prompt.ts";
import type { Host } from "../host.ts";
import { gitBranch } from "../platform/git-branch.ts";
import { isSameOrUnder } from "../platform/paths.ts";
import { canBlockWrites } from "../platform/write-block.ts";
import type { McpProfile } from "../session/ports.ts";
import type { Settings } from "../store/settings.ts";
import { isChatFolder, makeChatFolder } from "./chats.ts";

/** A message made now. */
export const newMessage = (words: string, rest: Partial<QueuedMessage> = {}): QueuedMessage => ({
  id: v7(),
  text: words,
  attachments: [],
  createdAt: Date.now(),
  ...rest,
});

export const projectsOf = (host: Host): Project[] => host.db.projects().map((project) => ({ ...project, branch: gitBranch(project.path) }));

export function publishProjects(host: Host): void {
  host.events.publish({ type: "projects", seq: host.events.nextSeq(), projects: projectsOf(host) });
}

/** What the caller of a new session decides. What it leaves out follows the user's settings. */
export type NewSession = Partial<Omit<CreateThread, "cwd">> & {
  /** Null for a session with no project. */
  readonly cwd: string | null;
  /** How its first message came about, when no user typed it. */
  readonly origin?: EntryOrigin;
  /** The folder may be one the host does not work in yet, which then becomes a trusted project. */
  readonly anywhere: boolean;
  /** Restricts which of m4code's MCP tools this session receives (`readonly_worker` for read-only delegates). */
  readonly mcpProfile?: McpProfile;
};

interface Chosen {
  readonly harness: Harness;
  readonly model: string | null;
  readonly effort: string | null;
  readonly permission: Permission | null;
  /** It works for another session. */
  readonly parented: boolean;
  /** Null follows the settings. */
  readonly projectOnly: boolean | null;
}

/** The options a new session starts with. */
export function startingOptions(settings: Settings, chosen: Chosen): Pick<ThreadSummary, "model" | "effort" | "permission" | "projectOnly"> {
  const { model, effort, permission_mode, project_only } = settings.new_session;
  return {
    model: chosen.model ?? (settings.harness === chosen.harness ? model : null),
    // The default effort is for the user's own sessions. One started by another session takes its model's own: a default its
    // model refuses would fail its start for a spawn the caller did nothing wrong on.
    effort: chosen.effort ?? (chosen.parented ? null : effort),
    permission: chosen.permission ?? permission_mode,
    // The setting follows the user to computers that can't do it, where it must not stop every new session. One asked for by
    // name, or by a session held to its project, is kept there too: its agent then refuses to start rather than run open.
    ...((chosen.projectOnly ?? (project_only && canBlockWrites())) ? { projectOnly: true } : {}),
  };
}

/** The project a folder is in: the deepest one, as a project may sit inside another. */
function projectAt(host: Host, folder: string): string | null {
  const roots = host.db.projects().flatMap(({ id, path }) => {
    const root = host.folders.resolve(path);
    return root !== null && isSameOrUnder(folder, root) ? [{ id, root }] : [];
  });
  return roots.reduce<{ id: string; root: string } | null>((best, at) => (best === null || at.root.length > best.root.length ? at : best), null)?.id ?? null;
}

/**
 * Where a session in `folder` belongs. A linked worktree lives outside its repository (m4code keeps its own in the data
 * folder): it belongs to the project of its main checkout, and the session is in a worktree from the start.
 */
const placeOf = (host: Host, folder: string): Effect.Effect<{ readonly projectId: string | null; readonly linked: boolean }> =>
  Effect.gen(function* () {
    if (isChatFolder(host, folder)) return { projectId: null, linked: false };
    const direct = projectAt(host, folder);
    if (direct !== null) return { projectId: direct, linked: false };
    const git = yield* detect(folder);
    if (git === null || isMain(git, git.root)) return { projectId: null, linked: false };
    const projectId = projectAt(host, mainCheckout(git));
    return { projectId, linked: projectId !== null };
  });

/** The row of a new session, stored without telling anyone or starting its agent, so a caller can give it a history first:
 * an agent reads the conversation once, when it starts. */
export const storeThread = (host: Host, wanted: NewSession): Effect.Effect<ThreadSummary, RpcError> =>
  Effect.gen(function* () {
    const { db } = host;
    const asked = wanted.cwd === null ? null : yield* host.folders.workspace(wanted.cwd, wanted.anywhere);
    const settings = host.settings.current;
    const harness = wanted.harness ?? settings.harness;
    const parentId = wanted.parentId ?? null;
    if (asked === null && (wanted.worktree === true || (wanted.worktreeName?.trim() ?? "") !== "")) {
      return yield* refuse("bad_request", "A session with no project has no worktrees.");
    }
    const id = v7();
    const cwd = asked ?? makeChatFolder(host, id);
    const place = yield* placeOf(host, cwd);
    let { projectId } = place;
    if (projectId === null && parentId === null && !isChatFolder(host, cwd)) {
      projectId = db.addProject(cwd, basename(cwd) || cwd, true);
      publishProjects(host);
    }
    const { model = null, effort = null, permission = null } = wanted;
    const { projectOnly = null } = wanted;
    const options = startingOptions(settings, { harness, model, effort, permission, parented: parentId !== null, projectOnly });
    const row = { ...newThread(cwd, projectId, harness), id };
    const name = wanted.worktreeName?.trim() ?? "";
    let folder = place.linked ? cwd : null;
    if (name !== "") {
      if (name.toLowerCase() !== "main") folder = yield* host.worktrees.startIn(cwd, name, wanted.worktreeBase ?? "main");
    } else if (wanted.worktree === true) {
      folder = yield* host.worktrees.create(cwd, row.id);
    }
    const thread: ThreadSummary = {
      ...row,
      ...options,
      cwd: folder ?? cwd,
      worktree: folder,
      effort: host.insight.fitEffort(harness, options.model, options.effort),
      parentId,
      side: wanted.side ?? false,
      title: row.title,
      // Read now: the parent may have been held to its project while the worktree was made.
      ...(parentId !== null && db.thread(parentId)?.projectOnly === true ? { projectOnly: true } : {}),
    };
    yield* Effect.try({ try: () => db.insertThread(thread), catch: (error) => refuse("failed", (error as Error).message) });
    // The session reads what tools it gets before it takes its first message.
    if (wanted.mcpProfile !== undefined) db.setThreadMeta(thread.id, { mcpProfile: wanted.mcpProfile });
    return thread;
  });

/** Tell the clients about a stored session, start its agent, and send it its first message when there is one. */
export function openThread(host: Host, thread: ThreadSummary, first: QueuedMessage | null): void {
  host.live.publishNew(thread);
  host.sessions.start(thread.id);
  if (first !== null) host.sessions.deliver(thread.id, first, false);
}

/** A new session, and its first message when one came with it. */
export const createThread = (host: Host, wanted: NewSession): Effect.Effect<ThreadSummary, RpcError> =>
  Effect.gen(function* () {
    const { attachments = [], origin } = wanted;
    const prompt = wanted.prompt ?? "";
    const missing = host.attachments.check(attachments);
    if (missing !== null) return yield* missing;
    const says = prompt.trim() !== "" || attachments.length > 0;
    // Resolve the default harness once so sign-in validation and thread creation always agree.
    const harness = wanted.harness ?? host.settings.current.harness;
    // A harness known signed out takes no new message until its sign-in is read again, before a session is created.
    if (says) yield* host.harnesses.refuseSignedOut(harness);
    const thread = yield* storeThread(host, { ...wanted, harness });
    // Name the session from its first prompt now, not when the booted agent sends it: the client shows the provisional
    // title and its pending mark from the start, instead of "New session" while the agent starts. The guards are the
    // ones sendTurn uses before calling maybeTitle; fromPrompt's own checks cover the rest (already named, no model).
    if (says && !prompt.startsWith("/") && !isHiddenPrompt(prompt)) host.titles.fromPrompt(thread.id, prompt);
    // Re-read so the published and returned row carries the provisional title and pending state from fromPrompt.
    const fresh = host.live.decorate(host.db.thread(thread.id) ?? thread);
    openThread(host, fresh, says ? newMessage(prompt, { attachments, ...(origin === undefined ? {} : { origin }) }) : null);
    return fresh;
  });
