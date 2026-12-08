/**
 * The home pane's decisions: which sessions count as recent, how their age reads, and whether the host has
 * older sessions to offer.
 */
import type { ThreadSummary } from "@/protocol/ThreadSummary";
import type { ImporterPreview } from "@/runtime/api";

/** Five fits beside the new-session composer without turning home into a list. */
export const RECENT_LIMIT = 5;

/**
 * Sessions worth resuming from home: top-level ones (a child session lives inside its parent's card), not
 * archived, not a side chat, most recent first.
 */
export function recentThreads(threads: ThreadSummary[], limit = RECENT_LIMIT): ThreadSummary[] {
  return threads
    .filter((thread) => thread.parentId === null && thread.archivedAt === null && !thread.side)
    .sort((left, right) => right.lastActivity - left.lastActivity)
    .slice(0, limit);
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** "just now", "12m", "3h", "2d", then the date: the row is one line and the exact time is not the point. */
export function relativeTime(at: number, now: number): string {
  const elapsed = Math.max(0, now - at);
  if (elapsed < MINUTE) return "just now";
  if (elapsed < HOUR) return `${Math.floor(elapsed / MINUTE)}m`;
  if (elapsed < DAY) return `${Math.floor(elapsed / HOUR)}h`;
  if (elapsed < 7 * DAY) return `${Math.floor(elapsed / DAY)}d`;
  const date = new Date(at);
  return `${MONTHS[date.getMonth()]} ${date.getDate()}`;
}

/** The one line offering the host's legacy sessions, or null when there is nothing to import. */
export function importOffer(preview: ImporterPreview | null): string | null {
  if (!preview || preview.threads === 0) return null;
  const sessions = `${preview.threads} ${preview.threads === 1 ? "session" : "sessions"}`;
  const projects =
    preview.projects === 0
      ? ""
      : ` in ${preview.projects} ${preview.projects === 1 ? "project" : "projects"}`;
  return `Found ${sessions}${projects} from an earlier m4code.`;
}
