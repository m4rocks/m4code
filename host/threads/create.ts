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
import type { Host } from "../host.ts";
import { gitBranch } from "../platform/git-branch.ts";
import { isSameOrUnder } from "../platform/paths.ts";
import type { McpProfile } from "../session/ports.ts";
import type { Settings } from "../store/settings.ts";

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
  readonly cwd: string;
  /** How its first message came about, when no user typed it. */
  readonly origin?: EntryOrigin;
  /** The folder may be one the host does not work in yet, which then becomes a trusted project. */
  readonly anywhere: boolean;
  /** A session m4code runs for one bounded task. */
  readonly worker?: { readonly profile: McpProfile; readonly kind: string; readonly title: string };
};

interface Chosen {
  readonly harness: Harness;
  readonly model: string | null;
  readonly effort: string | null;
  readonly permission: Permission | null;
  /** It works for another session. */
  readonly parented: boolean;
}

/** The options a new session starts with. */
export function startingOptions(settings: Settings, chosen: Chosen): Pick<ThreadSummary, "model" | "effort" | "permission"> {
  const { model, effort, permission_mode } = settings.new_session;
  return {
    model: chosen.model ?? (settings.harness === chosen.harness ? model : null),
    // The default effort is for the user's own sessions. One started by another session takes its model's own: a default its
    // model refuses would fail its start for a spawn the caller did nothing wrong on.
    effort: chosen.effort ?? (chosen.parented ? null : effort),
    permission: chosen.permission ?? permission_mode,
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
    const cwd = yield* host.folders.workspace(wanted.cwd, wanted.anywhere);
    const settings = host.settings.current;
    const harness = wanted.harness ?? settings.harness;
    const parentId = wanted.parentId ?? null;
    const place = yield* placeOf(host, cwd);
    let { projectId } = place;
    if (projectId === null && parentId === null) {
      projectId = db.addProject(cwd, basename(cwd) || cwd, true);
      publishProjects(host);
    }
    const { model = null, effort = null, permission = null } = wanted;
    const options = startingOptions(settings, { harness, model, effort, permission, parented: parentId !== null });
    const row = newThread(cwd, projectId, harness);
    const name = wanted.worktreeName?.trim() ?? "";
    let folder = place.linked ? cwd : null;
    if (name !== "" && name.toLowerCase() !== "main") folder = yield* host.worktrees.startIn(cwd, name, wanted.worktreeBase ?? "main");
    else if (wanted.worktree === true) folder = yield* host.worktrees.create(cwd, row.id);
    const thread: ThreadSummary = {
      ...row,
      ...options,
      cwd: folder ?? cwd,
      worktree: folder,
      effort: host.insight.fitEffort(harness, options.model, options.effort),
      parentId,
      side: wanted.side ?? false,
      title: wanted.worker?.title ?? row.title,
    };
    yield* Effect.try({ try: () => db.insertThread(thread), catch: (error) => refuse("failed", (error as Error).message) });
    // The session reads what tools it gets before it takes its first message.
    if (wanted.worker !== undefined) db.setThreadMeta(thread.id, { mcpProfile: wanted.worker.profile, asymmetricKind: wanted.worker.kind });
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
    const thread = yield* storeThread(host, wanted);
    const says = prompt.trim() !== "" || attachments.length > 0;
    openThread(host, thread, says ? newMessage(prompt, { attachments, ...(origin === undefined ? {} : { origin }) }) : null);
    return thread;
  });
