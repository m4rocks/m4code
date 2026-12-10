import type { ThreadSummary } from "@/protocol/ThreadSummary";

/**
 * What the session list draws, in order: the sessions, then the shelves the tucked-away sessions live on (done,
 * snoozed, archived). Pure, so ordering, nesting and the snooze clock are testable without a host.
 *
 * The list does not reorder itself as sessions work: a session keeps its place (pinned first, then newest started
 * first), as the old app's list did. A session marked done leaves it for the Done shelf.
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
  | "position"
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
export type SessionPlacement = "inbox" | "done" | "snoozed" | "archived" | "hidden";

export function sessionPlacement(thread: SessionThread, now: number): SessionPlacement {
  if (thread.side) return "hidden";
  if (thread.archivedAt !== null) return "archived";
  // A snooze that has run out is not a snooze: the session is back in the list by itself.
  if (thread.snoozedUntil !== null && thread.snoozedUntil > now) return "snoozed";
  if (thread.settledAt !== null) return "done";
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

export interface SessionThreadRow {
  kind: "thread";
  thread: SessionThread;
  /** 0 at the top level, 1 under a parent, and so on. */
  depth: number;
  childCount: number;
  childrenOpen: boolean;
}

export type SessionShelf = "done" | "snoozed" | "archived";

export interface SessionShelfRow {
  kind: "shelf";
  shelf: SessionShelf;
  count: number;
  expanded: boolean;
}

export type SessionRow = SessionThreadRow | SessionShelfRow;

export interface SessionListOptions {
  /**
   * Parent ids the user opened or closed. A parent with no entry is open while it is unsettled and folded
   * once it has settled, so a finished session does not keep its subagents on screen.
   */
  childrenOpen?: Readonly<Record<string, boolean>>;
  shelves?: Readonly<Record<SessionShelf, boolean>>;
  /** Lists every session at the top level, ignoring nesting. For stepping session to session. */
  flat?: boolean;
}

/**
 * The time `buildSessionList` needs to place every session as it would at `now`: the latest snooze that has already
 * run out, or 0. Placement only changes when a snooze runs out, so a list built at this time stays right until the
 * next one does, and a clock tick that crosses no wake-up leaves the list as it was.
 */
export function placementTime(threads: readonly SessionThread[], now: number): number {
  let latest = 0;
  for (const thread of threads) {
    const until = thread.snoozedUntil;
    if (until !== null && until <= now && until > latest) latest = until;
  }
  return latest;
}

export function buildSessionList(
  threads: readonly SessionThread[],
  now: number,
  options: SessionListOptions = {},
): SessionRow[] {
  const childrenOpen = options.childrenOpen ?? {};
  const shelves = options.shelves ?? { done: false, snoozed: false, archived: false };
  const flat = options.flat === true;

  const known = new Set(threads.map((thread) => thread.id));
  const inbox = new Map<string, SessionThread>();
  const done: SessionThread[] = [];
  const snoozed: SessionThread[] = [];
  const archived: SessionThread[] = [];

  for (const thread of threads) {
    const placement = sessionPlacement(thread, now);
    if (placement === "hidden") continue;
    if (placement === "archived") archived.push(thread);
    else if (placement === "snoozed") snoozed.push(thread);
    // A subagent finishes long before its parent: it stays under the parent rather than leaving for the shelf.
    else if (placement === "done" && (flat || thread.parentId === null || !known.has(thread.parentId))) done.push(thread);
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
    } else if (!known.has(parentId)) {
      roots.push(thread);
    }
  }

  const rows: SessionRow[] = [];
  const push = (thread: SessionThread, depth: number, branch: Set<string>): void => {
    if (branch.has(thread.id)) return;
    branch.add(thread.id);
    const kids = [...(childrenOf.get(thread.id) ?? [])].sort(byCreatedAt);
    // A subtree's own open state applies to its own children only, so each level is read here.
    const open = childrenOpen[thread.id] ?? thread.settledAt === null;
    rows.push({ kind: "thread", thread, depth, childCount: kids.length, childrenOpen: open && kids.length > 0 });
    if (!open) return;
    for (const child of kids) push(child, depth + 1, branch);
  };
  const seen = new Set<string>();
  for (const root of [...roots].sort(byPinnedThenCreated)) push(root, 0, seen);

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
  done.sort((left, right) => (right.settledAt ?? 0) - (left.settledAt ?? 0) || byCreatedDesc(left, right));
  pushShelf("done", done);
  pushShelf("snoozed", snoozed);
  pushShelf("archived", archived);

  return rows;
}

function byActivityDesc(left: SessionThread, right: SessionThread): number {
  return (
    right.lastActivity - left.lastActivity ||
    left.title.localeCompare(right.title) ||
    left.id.localeCompare(right.id)
  );
}

/** Newest started first; a session's place does not change while it works. */
function byCreatedDesc(left: SessionThread, right: SessionThread): number {
  return right.createdAt - left.createdAt || left.id.localeCompare(right.id);
}

/**
 * Where a session sorts in its group, newest first: where it was dragged to, else when it was pinned or started. All
 * three are milliseconds, so a dragged session lands between the two it was dropped between.
 */
export function sortKey(thread: Pick<SessionThread, "position" | "pinnedAt" | "createdAt">): number {
  return thread.position ?? thread.pinnedAt ?? thread.createdAt;
}

/** Pinned sessions lead; each group keeps the order it was dragged into, and otherwise the newest first. */
export function byPinnedThenCreated(left: SessionThread, right: SessionThread): number {
  const leftPinned = left.pinnedAt !== null;
  const rightPinned = right.pinnedAt !== null;
  if (leftPinned !== rightPinned) return leftPinned ? -1 : 1;
  return sortKey(right) - sortKey(left) || byCreatedDesc(left, right);
}

/**
 * Where a session dropped between `above` and `below` (either missing at an end of the list) goes: between their
 * keys, and in the pinned group when it lands among pinned sessions.
 */
export function dropPlace(
  above: SessionThread | undefined,
  below: SessionThread | undefined,
): { position: number; pinned: boolean } | null {
  if (above === undefined && below === undefined) return null;
  // The group follows the session above, or the one below at the very top.
  const pinned = (above ?? below)!.pinnedAt !== null;
  const STEP = 1000;
  if (above !== undefined && below !== undefined && (below.pinnedAt !== null) === pinned) {
    return { position: Math.round((sortKey(above) + sortKey(below)) / 2), pinned };
  }
  if (above !== undefined) return { position: sortKey(above) - STEP, pinned };
  return { position: sortKey(below!) + STEP, pinned };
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
const TIME_FORMAT = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });
const WEEKDAY_FORMAT = new Intl.DateTimeFormat(undefined, { weekday: "short" });

let cachedPresetsMinute = -1;
let cachedPresets: SnoozePreset[] = [];

/** The snooze menu: an hour, this evening, tomorrow morning, next week. Soonest first. */
export function snoozePresets(now: number): SnoozePreset[] {
  const minute = Math.floor(now / 60_000);
  if (minute === cachedPresetsMinute && cachedPresets.length > 0 && cachedPresets[0]!.until > now) {
    // Only reuse when the `In 1 hour` offset aligns to the exact `now` (within the same second) or cache formatting.
    if (Math.abs(cachedPresets[0]!.until - (now + HOUR_MS)) < 1_000) return cachedPresets;
  }
  const options: SnoozePreset[] = [
    preset("hour", "In 1 hour", now + HOUR_MS, now),
    preset("tonight", "This evening", localWake(now, 0, 18, 0), now),
    preset("tomorrow", "Tomorrow", localWake(now, 1, 9, 0), now),
    preset("next-week", "Next week", localWake(now, daysUntilMonday(now), 9, 0), now),
  ];
  const seen = new Set<number>();
  const result = options
    // A time that has already passed today is not on the menu.
    .filter((option) => option.until > now)
    .sort((left, right) => left.until - right.until)
    // Two options landing on one minute are one option; the sooner label stays.
    .filter((option) => {
      const m = Math.floor(option.until / 60_000);
      if (seen.has(m)) return false;
      seen.add(m);
      return true;
    });
  cachedPresetsMinute = minute;
  cachedPresets = result;
  return result;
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
  const nowDate = new Date(now);
  const time = TIME_FORMAT.format(wake);
  if (
    nowDate.getFullYear() === wake.getFullYear() &&
    nowDate.getMonth() === wake.getMonth() &&
    nowDate.getDate() === wake.getDate()
  ) {
    return time;
  }
  return `${WEEKDAY_FORMAT.format(wake)} ${time}`;
}
