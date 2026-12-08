import type { Project } from "@/protocol/Project";
import type { ThreadSummary } from "@/protocol/ThreadSummary";

/**
 * What the session list draws, in order: projects, their sessions, and the two shelves the tucked-away
 * sessions live on. Pure, so grouping, sorting, nesting and the snooze clock are testable without a host.
 *
 * One deliberate difference from t3code's sidebar: a working session is not moved into a separate section
 * and hidden. Only snoozed and archived sessions leave the main list.
 */

/** The fields the list reads. Narrower than `ThreadSummary` so a test can build one in three lines. */
export type SessionThread = Pick<
  ThreadSummary,
  | "id"
  | "projectId"
  | "cwd"
  | "title"
  | "harness"
  | "status"
  | "createdAt"
  | "lastActivity"
  | "lastVisitedAt"
  | "settledAt"
  | "snoozedUntil"
  | "pinnedAt"
  | "archivedAt"
  | "parentId"
  | "side"
  | "worktree"
>;

/** The attention a row's indicator shows. `starting` reads as working: both are a spinner. */
export type SessionStatus = "working" | "needsYou" | "failed" | "limited" | "idle" | "closed";

export function sessionStatus(thread: Pick<SessionThread, "status">): SessionStatus {
  switch (thread.status) {
    case "starting":
    case "working":
      return "working";
    case "needsYou":
    case "failed":
    case "limited":
    case "idle":
    case "closed":
      return thread.status;
  }
}

/** Where a session sits: the main list, a shelf, or nowhere (a side chat is a second conversation). */
export type SessionPlacement = "inbox" | "snoozed" | "archived" | "hidden";

export function sessionPlacement(thread: SessionThread, now: number): SessionPlacement {
  if (thread.side) return "hidden";
  if (thread.archivedAt !== null) return "archived";
  // A snooze that has run out is not a snooze: the session is back in the list by itself.
  if (thread.snoozedUntil !== null && thread.snoozedUntil > now) return "snoozed";
  return "inbox";
}

export function isSnoozed(thread: SessionThread, now: number): boolean {
  return sessionPlacement(thread, now) === "snoozed";
}

export function isArchived(thread: Pick<SessionThread, "archivedAt">): boolean {
  return thread.archivedAt !== null;
}

/** Anything that moved after the last visit is unread; a session nobody opened is unread from the start. */
export function isUnread(thread: Pick<SessionThread, "lastActivity" | "lastVisitedAt">): boolean {
  return thread.lastActivity > (thread.lastVisitedAt ?? 0);
}

/**
 * The unread dot is for a session that finished and nobody has looked at. A working, failed or waiting
 * session already says more with its indicator, so it gets no dot.
 */
export function showsUnreadDot(thread: SessionThread, now: number): boolean {
  if (sessionPlacement(thread, now) !== "inbox") return false;
  const status = sessionStatus(thread);
  return (status === "idle" || status === "closed") && isUnread(thread);
}

/** The dot a closed project folder shows: its most urgent hidden session. */
export type SessionGroupDot = "attention" | "failed" | "unread" | "working";

export function sessionGroupDot(threads: readonly SessionThread[], now: number): SessionGroupDot | null {
  if (threads.some((thread) => isAttention(sessionStatus(thread)))) return "attention";
  if (threads.some((thread) => sessionStatus(thread) === "failed")) return "failed";
  if (threads.some((thread) => showsUnreadDot(thread, now))) return "unread";
  if (threads.some((thread) => sessionStatus(thread) === "working")) return "working";
  return null;
}

function isAttention(status: SessionStatus): boolean {
  return status === "needsYou" || status === "limited";
}

export interface SessionProjectRow {
  kind: "project";
  /** Stable id for collapse state and React keys: a project id, or the folder a project-less session lives in. */
  key: string;
  projectId: string | null;
  name: string;
  path: string;
  collapsed: boolean;
  /** Sessions in the group, nested ones included. */
  count: number;
  /** Only a closed group says why it is worth opening. */
  dot: SessionGroupDot | null;
}

export interface SessionThreadRow {
  kind: "thread";
  thread: SessionThread;
  /** 0 in the group, 1 under a parent, and so on. */
  depth: number;
  childCount: number;
  childrenOpen: boolean;
}

export type SessionShelf = "snoozed" | "archived";

export interface SessionShelfRow {
  kind: "shelf";
  shelf: SessionShelf;
  count: number;
  expanded: boolean;
}

export type SessionRow = SessionProjectRow | SessionThreadRow | SessionShelfRow;

export interface SessionListOptions {
  projects: readonly Project[];
  /** Group keys the user closed. */
  collapsed?: Readonly<Record<string, boolean>>;
  /**
   * Parent ids the user opened or closed. A parent with no entry is open while it is unsettled and folded
   * once it has settled, so a finished session does not keep its subagents on screen.
   */
  childrenOpen?: Readonly<Record<string, boolean>>;
  shelves?: Readonly<Record<SessionShelf, boolean>>;
  /** Case-insensitive title filter. */
  query?: string;
  /** Lists every session as a group member, ignoring folders and nesting. For stepping session to session. */
  flat?: boolean;
}

const NO_PROJECT_PREFIX = "folder:";
const PROJECT_PREFIX = "project:";

/** The last segment of a path, for a folder name or a worktree badge. */
export function lastPathSegment(path: string): string {
  const parts = path.split(/[\\/]+/).filter((part) => part.length > 0);
  return parts.length > 0 ? parts[parts.length - 1]! : path;
}

export function buildSessionList(
  threads: readonly SessionThread[],
  now: number,
  options: SessionListOptions,
): SessionRow[] {
  const query = (options.query ?? "").trim().toLocaleLowerCase();
  const matches = (thread: SessionThread) =>
    query.length === 0 || thread.title.toLocaleLowerCase().includes(query);
  const collapsed = options.collapsed ?? {};
  const childrenOpen = options.childrenOpen ?? {};
  const shelves = options.shelves ?? { snoozed: false, archived: false };
  const flat = options.flat === true;

  const known = new Set(threads.map((thread) => thread.id));
  const inbox = new Map<string, SessionThread>();
  const snoozed: SessionThread[] = [];
  const archived: SessionThread[] = [];

  for (const thread of threads) {
    const placement = sessionPlacement(thread, now);
    if (placement === "hidden" || !matches(thread)) continue;
    if (placement === "archived") archived.push(thread);
    else if (placement === "snoozed") snoozed.push(thread);
    else inbox.set(thread.id, thread);
  }

  // Children hang under their parent while it is in the list. A child of an archived or snoozed parent goes
  // with it; a child whose parent is gone stands on its own, so a session is never lost.
  const childrenOf = new Map<string, SessionThread[]>();
  const roots: SessionThread[] = [];
  for (const thread of inbox.values()) {
    const parentId = thread.parentId;
    if (flat || parentId === null) {
      roots.push(thread);
    } else if (inbox.has(parentId)) {
      const bucket = childrenOf.get(parentId);
      if (bucket) bucket.push(thread);
      else childrenOf.set(parentId, [thread]);
    } else if (query.length > 0 || !known.has(parentId)) {
      // A search shows what it matched, so a child whose parent it did not match stands on its own.
      roots.push(thread);
    }
  }

  const projects = new Map(options.projects.map((project) => [project.id, project]));
  interface Group {
    key: string;
    projectId: string | null;
    name: string;
    path: string;
    roots: SessionThread[];
  }
  const groups = new Map<string, Group>();
  const groupFor = (thread: SessionThread): Group => {
    const project = thread.projectId === null ? undefined : projects.get(thread.projectId);
    const key = project ? `${PROJECT_PREFIX}${project.id}` : `${NO_PROJECT_PREFIX}${thread.cwd}`;
    const existing = groups.get(key);
    if (existing) return existing;
    const created: Group = {
      key,
      projectId: project?.id ?? null,
      name: project?.name ?? lastPathSegment(thread.cwd),
      path: project?.path ?? thread.cwd,
      roots: [],
    };
    groups.set(key, created);
    return created;
  };

  // A project with no sessions still gets a header: its button is how a session starts there.
  if (!flat) {
    for (const project of options.projects) {
      groups.set(`${PROJECT_PREFIX}${project.id}`, {
        key: `${PROJECT_PREFIX}${project.id}`,
        projectId: project.id,
        name: project.name,
        path: project.path,
        roots: [],
      });
    }
  }
  for (const thread of roots) groupFor(thread).roots.push(thread);

  const ordered = [...groups.values()]
    .map((group) => ({ group, activity: newestActivity(group.roots) }))
    .sort(
      (left, right) =>
        right.activity - left.activity ||
        left.group.name.localeCompare(right.group.name) ||
        left.group.key.localeCompare(right.group.key),
    )
    .map((entry) => entry.group);

  const rows: SessionRow[] = [];
  for (const group of ordered) {
    if (group.roots.length === 0 && (flat || query.length > 0)) continue;
    const members = membersOf(group.roots, childrenOf);
    const closed = !flat && Boolean(collapsed[group.key]);
    rows.push({
      kind: "project",
      key: group.key,
      projectId: group.projectId,
      name: group.name,
      path: group.path,
      collapsed: closed,
      count: members.length,
      dot: closed ? sessionGroupDot(members, now) : null,
    });
    if (closed) continue;

    const push = (thread: SessionThread, depth: number, branch: Set<string>): void => {
      if (branch.has(thread.id)) return;
      branch.add(thread.id);
      const kids = [...(childrenOf.get(thread.id) ?? [])].sort(byCreatedAt);
      // A subtree's own open state applies to its own children only, so each level is read here.
      const open = childrenOpen[thread.id] ?? thread.settledAt === null;
      rows.push({
        kind: "thread",
        thread,
        depth,
        childCount: kids.length,
        childrenOpen: open && kids.length > 0,
      });
      if (!open) return;
      for (const child of kids) push(child, depth + 1, branch);
    };

    const seen = new Set<string>();
    for (const root of [...group.roots].sort(byPinnedThenActivity)) push(root, 0, seen);
  }

  snoozed.sort(
    (left, right) => (left.snoozedUntil ?? 0) - (right.snoozedUntil ?? 0) || byActivityDesc(left, right),
  );
  archived.sort((left, right) => (right.archivedAt ?? 0) - (left.archivedAt ?? 0) || byActivityDesc(left, right));

  const pushShelf = (shelf: SessionShelf, threads: readonly SessionThread[]): void => {
    if (threads.length === 0) return;
    const expanded = shelves[shelf];
    rows.push({ kind: "shelf", shelf, count: threads.length, expanded });
    if (!expanded) return;
    for (const thread of threads) {
      rows.push({ kind: "thread", thread, depth: 0, childCount: 0, childrenOpen: false });
    }
  };
  pushShelf("snoozed", snoozed);
  pushShelf("archived", archived);

  return rows;
}

function newestActivity(threads: readonly SessionThread[]): number {
  return threads.reduce((latest, thread) => Math.max(latest, thread.lastActivity), Number.NEGATIVE_INFINITY);
}

function membersOf(
  roots: readonly SessionThread[],
  childrenOf: ReadonlyMap<string, SessionThread[]>,
): SessionThread[] {
  const seen = new Map<string, SessionThread>();
  const walk = (thread: SessionThread): void => {
    if (seen.has(thread.id)) return;
    seen.set(thread.id, thread);
    for (const child of childrenOf.get(thread.id) ?? []) walk(child);
  };
  for (const root of roots) walk(root);
  return [...seen.values()];
}

function byActivityDesc(left: SessionThread, right: SessionThread): number {
  return (
    right.lastActivity - left.lastActivity ||
    left.title.localeCompare(right.title) ||
    left.id.localeCompare(right.id)
  );
}

/** Pinned sessions lead their project; the rest follow the newest activity first. */
export function byPinnedThenActivity(left: SessionThread, right: SessionThread): number {
  const leftPinned = left.pinnedAt !== null;
  const rightPinned = right.pinnedAt !== null;
  if (leftPinned !== rightPinned) return leftPinned ? -1 : 1;
  if (leftPinned && rightPinned) {
    const byPin = (right.pinnedAt ?? 0) - (left.pinnedAt ?? 0);
    if (byPin !== 0) return byPin;
  }
  return byActivityDesc(left, right);
}

/** Subagents read in the order they started. */
function byCreatedAt(left: SessionThread, right: SessionThread): number {
  return left.createdAt - right.createdAt || left.id.localeCompare(right.id);
}

/** Session ids in row order, for stepping the keyboard highlight and `threads.next`. */
export function threadRowIds(rows: readonly SessionRow[]): string[] {
  const ids: string[] = [];
  for (const row of rows) if (row.kind === "thread") ids.push(row.thread.id);
  return ids;
}

/** The next id in `order`, wrapping at either end; null when nothing is listed. */
export function stepSessionId(order: readonly string[], currentId: string | null, delta: number): string | null {
  if (order.length === 0) return null;
  const current = currentId === null ? -1 : order.indexOf(currentId);
  if (current === -1) return delta >= 0 ? order[0]! : order[order.length - 1]!;
  const next = (((current + delta) % order.length) + order.length) % order.length;
  return order[next]!;
}

export interface RelativeTime {
  /** What the row draws: `now`, `5m`, `3h`, `2d`. */
  value: string;
  /** What a screen reader says. */
  label: string;
}

export function relativeTime(timestamp: number, now: number): RelativeTime {
  const seconds = Math.max(0, Math.floor((now - timestamp) / 1000));
  if (seconds < 60) return { value: "now", label: "just now" };
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return { value: `${minutes}m`, label: `${counted(minutes, "minute")} ago` };
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return { value: `${hours}h`, label: `${counted(hours, "hour")} ago` };
  const days = Math.floor(hours / 24);
  return { value: `${days}d`, label: `${counted(days, "day")} ago` };
}

function counted(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

/** How long a snoozed session has left, in the row's own clock style. */
export function snoozeWakeLabel(until: number, now: number): string {
  // Clock minutes, so a duration that keeps the seconds still reads as whole minutes.
  const minutes = Math.max(1, Math.floor(until / 60_000) - Math.floor(now / 60_000));
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 24 * 60) return `${Math.ceil(minutes / 60)}h`;
  return `${Math.ceil(minutes / (24 * 60))}d`;
}

export interface SnoozePreset {
  id: string;
  label: string;
  /** The wake time as the menu writes it: `18:00`, or `Mon 09:00` another day. */
  when: string;
  /** Epoch milliseconds. */
  until: number;
}

const HOUR_MS = 60 * 60 * 1000;
const MONDAY = 1;

/** The snooze menu: an hour, this evening, tomorrow morning, next week. Soonest first. */
export function snoozePresets(now: number): SnoozePreset[] {
  const options: SnoozePreset[] = [
    preset("hour", "In 1 hour", now + HOUR_MS, now),
    preset("tonight", "This evening", localWake(now, 0, 18, 0), now),
    preset("tomorrow", "Tomorrow", localWake(now, 1, 9, 0), now),
    preset("next-week", "Next week", localWake(now, daysUntilMonday(now), 9, 0), now),
  ];
  const seen = new Set<number>();
  return options
    // A time that has already passed today is not on the menu.
    .filter((option) => option.until > now)
    .sort((left, right) => left.until - right.until)
    // Two options landing on one minute are one option; the sooner label stays.
    .filter((option) => {
      const minute = Math.floor(option.until / 60_000);
      if (seen.has(minute)) return false;
      seen.add(minute);
      return true;
    });
}

function preset(id: string, label: string, until: number, now: number): SnoozePreset {
  return { id, label, when: wakeTimeLabel(until, now), until };
}

/** A local date `days` after `now`, at `hour:minute`. Calendar days, so a DST change cannot skip one. */
function localWake(now: number, days: number, hour: number, minute: number): number {
  const wake = new Date(now);
  wake.setDate(wake.getDate() + days);
  wake.setHours(hour, minute, 0, 0);
  return wake.getTime();
}

function daysUntilMonday(now: number): number {
  return (MONDAY - new Date(now).getDay() + 7) % 7 || 7;
}

export function wakeTimeLabel(until: number, now: number): string {
  const wake = new Date(until);
  const time = wake.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  if (new Date(now).toDateString() === wake.toDateString()) return time;
  return `${wake.toLocaleDateString(undefined, { weekday: "short" })} ${time}`;
}
