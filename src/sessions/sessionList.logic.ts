import { lastPathSegment } from "@/lib/path";
import type { ThreadSummary } from "@/protocol/ThreadSummary";
import { isSubagentActive, subagentPhaseOfStatus } from "@/subagent/subagent.logic";

/**
 * What the session list draws, in order: the sessions, then the shelves the tucked-away sessions live on
 * (snoozed, closed). Pure, so ordering and the snooze clock are testable without a host.
 *
 * The list does not reorder itself as sessions work: a session keeps its place (pinned first, then newest started
 * first), as the old app's list did. A closed session leaves it for the Closed shelf.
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
  | "snoozedUntil"
  | "pinnedAt"
  | "closedAt"
  | "parentId"
  | "side"
  | "worktree"
  | "position"
  | "currentStep"
  | "titlePending"
  | "limitResetsAt"
  | "resumes"
> &
  Partial<Pick<ThreadSummary, "statusReason">>;

/** The attention a row's indicator shows. `starting` reads as working: both are a spinner. */
export type SessionStatus = "working" | "needsYou" | "failed" | "limited" | "idle" | "stopped";

function ownSessionStatus(status: SessionThread["status"]): SessionStatus {
  switch (status) {
    case "starting":
    case "working":
      return "working";
    case "needsYou":
    case "failed":
    case "limited":
    case "idle":
    case "stopped":
      return status;
  }
}

/** Where a session works, in a word: its project, "No project", or else its folder's name. */
export function placeName(thread: { projectId: string | null; cwd: string }, project: string | undefined): string {
  return project || (thread.projectId === null ? "No project" : lastPathSegment(thread.cwd));
}

/**
 * Every session with an open non-side active subagent somewhere below it. Closed and side-chat branches are ignored
 * whole: neither a closed subagent nor anything under it is at work for the session above. Computed once per thread
 * map so rows do not each scan the whole map.
 */
export function activeSubagentParents(
  threads: Readonly<Record<string, SessionThread>>,
): ReadonlySet<string> {
  const parents = new Set<string>();
  for (const thread of Object.values(threads)) {
    if (
      thread.parentId === null ||
      thread.side ||
      thread.closedAt !== null ||
      !isSubagentActive(subagentPhaseOfStatus(thread.status, thread.statusReason))
    ) {
      continue;
    }
    const seen = new Set<string>([thread.id]);
    let parentId: string | null = thread.parentId;
    while (parentId !== null && !seen.has(parentId)) {
      const parent: SessionThread | undefined = threads[parentId];
      if (parent === undefined || parent.side || parent.closedAt !== null) break;
      if (parents.has(parentId)) break;
      parents.add(parentId);
      seen.add(parentId);
      parentId = parent.parentId;
    }
  }
  return parents;
}

export function sessionStatus(thread: Pick<SessionThread, "status">): SessionStatus;
export function sessionStatus(
  thread: SessionThread,
  activeParents: ReadonlySet<string> | Readonly<Record<string, SessionThread>>,
): SessionStatus;
export function sessionStatus(
  thread: Pick<SessionThread, "status"> & Partial<Pick<SessionThread, "id" | "closedAt">>,
  activeParents?: ReadonlySet<string> | Readonly<Record<string, SessionThread>>,
): SessionStatus {
  const own = ownSessionStatus(thread.status);
  // A session's own attention state (waiting on the user, failed or limited) says more than a working child does.
  if (own !== "idle" && own !== "stopped") return own;
  if (thread.id === undefined || activeParents === undefined) return own;
  if (thread.closedAt !== null && thread.closedAt !== undefined) return own;
  const parents =
    activeParents instanceof Set
      ? activeParents
      : activeSubagentParents(activeParents as Readonly<Record<string, SessionThread>>);
  return parents.has(thread.id) ? "working" : own;
}

/** Where a session sits: the main list, a shelf, or nowhere (a side chat is a second conversation). */
export type SessionPlacement = "inbox" | "snoozed" | "closed" | "hidden";

export function sessionPlacement(thread: SessionThread, now: number): SessionPlacement {
  if (thread.side) return "hidden";
  if (thread.closedAt !== null) return "closed";
  // A snooze that has run out is not a snooze: the session is back in the list by itself.
  if (thread.snoozedUntil !== null && thread.snoozedUntil > now) return "snoozed";
  return "inbox";
}

export function isSnoozed(thread: SessionThread, now: number): boolean {
  return sessionPlacement(thread, now) === "snoozed";
}

export function isClosed(thread: Pick<SessionThread, "closedAt">): boolean {
  return thread.closedAt !== null;
}

/** Whether a session is closed, itself or, for a subagent, with the session it works for: nothing in it runs any more. */
export function closedWithParent(threads: Readonly<Record<string, SessionThread>>, thread: SessionThread): boolean {
  const seen = new Set<string>();
  for (let at: SessionThread | undefined = thread; at !== undefined && !seen.has(at.id); at = threads[at.parentId ?? ""]) {
    if (isClosed(at)) return true;
    seen.add(at.id);
  }
  return false;
}

/** Anything that moved after the last visit is unread; a session nobody opened is unread from the start. */
export function isUnread(thread: Pick<SessionThread, "lastActivity" | "lastVisitedAt">): boolean {
  return thread.lastActivity > (thread.lastVisitedAt ?? 0);
}

/**
 * The unread dot is for a session that finished and nobody has looked at. A working, failed or waiting
 * session already says more with its indicator, so it gets no dot.
 */
export function showsUnreadDot(
  thread: SessionThread,
  now: number,
  status: SessionStatus = sessionStatus(thread),
): boolean {
  if (sessionPlacement(thread, now) !== "inbox") return false;
  return (status === "idle" || status === "stopped") && isUnread(thread);
}

export type SessionShelf = "snoozed" | "closed";

export interface SessionSections {
  /** The sessions in the list itself, in their order. */
  live: SessionThread[];
  /** The shelves with something on them, in the order they stand at the foot of the list. */
  shelves: { shelf: SessionShelf; threads: SessionThread[] }[];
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

export function buildSessionList(threads: readonly SessionThread[], now: number): SessionSections {
  const placed: Record<SessionPlacement, SessionThread[]> = { inbox: [], snoozed: [], closed: [], hidden: [] };
  for (const thread of threads) {
    // Subagents live in the right sidebar under their parent, not in the left session list.
    if (thread.parentId === null) placed[sessionPlacement(thread, now)].push(thread);
  }
  placed.inbox.sort(byPinnedThenCreated);
  placed.snoozed.sort(
    (left, right) => (left.snoozedUntil ?? 0) - (right.snoozedUntil ?? 0) || byActivityDesc(left, right),
  );
  placed.closed.sort((left, right) => (right.closedAt ?? 0) - (left.closedAt ?? 0) || byActivityDesc(left, right));
  return {
    live: placed.inbox,
    shelves: (["snoozed", "closed"] as const)
      .map((shelf) => ({ shelf, threads: placed[shelf] }))
      .filter((held) => held.threads.length > 0),
  };
}

/** The most recently closed top-level session, the one a reopen shortcut asks for; null when none is closed. */
export function latestClosedSessionId(threads: readonly SessionThread[], now: number): string | null {
  return buildSessionList(threads, now).shelves.find((shelf) => shelf.shelf === "closed")?.threads[0]?.id ?? null;
}

/** A session on its way out of the list: how it looked there, and the shelf it goes to. */
export interface Departure {
  thread: SessionThread;
  shelf: SessionShelf;
}

/** Past this many at once (a desktop back after a day away) the list just redraws. */
const MAX_DEPARTURES = 3;

/** The sessions that were in the list `before` and sit on a shelf `after`, whoever put them there. */
export function departures(
  before: Readonly<Record<string, SessionThread>>,
  after: Readonly<Record<string, SessionThread>>,
  now: number,
): Departure[] {
  const found: Departure[] = [];
  for (const [id, thread] of Object.entries(before)) {
    const next = after[id];
    if (next === undefined || next === thread || thread.parentId !== null || sessionPlacement(thread, now) !== "inbox") continue;
    const shelf = sessionPlacement(next, now);
    if (shelf === "closed" || shelf === "snoozed") found.push({ thread, shelf });
  }
  return found.length > MAX_DEPARTURES ? [] : found;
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

/** The session to answer next: the longest waiting, or the one after the open session when that one waits too. */
export function nextWaiting(threads: readonly SessionThread[], current: string | null): string | null {
  const waiting = threads
    .filter((thread) => thread.status === "needsYou" && thread.closedAt === null && thread.parentId === null)
    .sort((a, b) => a.lastActivity - b.lastActivity || a.id.localeCompare(b.id))
    .map((thread) => thread.id);
  if (waiting.length === 0) return null;
  return waiting[(waiting.indexOf(current ?? "") + 1) % waiting.length]!;
}

/** The next id in `order`, wrapping at either end; null when nothing is listed. */
export function stepSessionId(order: readonly string[], currentId: string | null, delta: number): string | null {
  if (order.length === 0) return null;
  const current = currentId === null ? -1 : order.indexOf(currentId);
  if (current === -1) return delta >= 0 ? order[0]! : order[order.length - 1]!;
  const next = (((current + delta) % order.length) + order.length) % order.length;
  return order[next]!;
}

/**
 * The session a number key jumps to, as browser tabs do: 1..8 pick that place in the list, 9 the last one however
 * many there are. Null when the list is empty, the slot is out of range, or the list has no session in that slot.
 */
export function sessionAtSlot(order: readonly string[], slot: number): string | null {
  if (order.length === 0 || slot < 1 || slot > 9) return null;
  if (slot === 9) return order[order.length - 1]!;
  return order[slot - 1] ?? null;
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
const TIME_FORMAT = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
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
