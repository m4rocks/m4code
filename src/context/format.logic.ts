/**
 * How the right sidebar writes numbers and times. Pure and locale-independent, so a test and the panel agree
 * and a screenshot does not move with the machine's locale.
 */

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** One decimal below a hundred, none above: `842`, `12.3k`, `1.4M`. */
function scaled(value: number, suffix: string): string {
  const shown = value < 100 ? Math.round(value * 10) / 10 : Math.round(value);
  return `${shown}${suffix}`;
}

export function formatTokens(tokens: number): string {
  const count = Math.max(0, Math.round(tokens));
  if (count < 1_000) return String(count);
  if (count < 1_000_000) return scaled(count / 1_000, "k");
  if (count < 1_000_000_000) return scaled(count / 1_000_000, "M");
  return scaled(count / 1_000_000_000, "B");
}

/** Dollars. `null` when the host has no price for the harness; cents stay readable below a dollar. */
export function formatCost(usd: number | null): string | null {
  if (usd === null || !Number.isFinite(usd)) return null;
  if (usd <= 0) return "$0.00";
  if (usd < 0.01) return "<$0.01";
  if (usd < 100) return `$${usd.toFixed(2)}`;
  return `$${Math.round(usd).toLocaleString("en-US")}`;
}

/** A fraction of a whole as a percentage: `0.423` -> `42%`. */
export function formatPercent(fraction: number | null): string | null {
  if (fraction === null || !Number.isFinite(fraction)) return null;
  const clamped = Math.min(1, Math.max(0, fraction));
  return `${Math.round(clamped * 100)}%`;
}

/** A span of time in words: `45s`, `12m`, `4h 5m`, `3d`. Zero or less is `now`. */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "now";
  if (ms < MINUTE) return `${Math.floor(ms / 1000)}s`;
  if (ms < HOUR) return `${Math.floor(ms / MINUTE)}m`;
  if (ms < DAY) {
    const hours = Math.floor(ms / HOUR);
    const minutes = Math.floor((ms % HOUR) / MINUTE);
    return minutes === 0 ? `${hours}h` : `${hours}h ${minutes}m`;
  }
  const days = Math.floor(ms / DAY);
  const hours = Math.floor((ms % DAY) / HOUR);
  return hours === 0 ? `${days}d` : `${days}d ${hours}h`;
}

/** When a usage window reopens: `null` when the host did not say. */
export function formatResetIn(resetsAt: number | null, now: number): string | null {
  if (resetsAt === null) return null;
  const left = resetsAt - now;
  return left <= 0 ? "now" : formatDuration(left);
}

/** A timestamp in the reader's own clock, for the tooltip of a relative time. */
export function formatDateTime(timestamp: number): string {
  const date = new Date(timestamp);
  const month = MONTHS[date.getMonth()] ?? "";
  const time = `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
  return `${month} ${date.getDate()}, ${date.getFullYear()} ${time}`;
}

/** How long ago something happened, falling back to a date past a week. */
export function formatRelative(timestamp: number, now: number): string {
  const elapsed = now - timestamp;
  if (!Number.isFinite(elapsed) || elapsed < 45_000) return "just now";
  if (elapsed < HOUR) return `${Math.floor(elapsed / MINUTE)}m ago`;
  if (elapsed < DAY) return `${Math.floor(elapsed / HOUR)}h ago`;
  if (elapsed < 7 * DAY) return `${Math.floor(elapsed / DAY)}d ago`;
  const date = new Date(timestamp);
  const month = MONTHS[date.getMonth()] ?? "";
  const sameYear = new Date(now).getFullYear() === date.getFullYear();
  return sameYear ? `${month} ${date.getDate()}` : `${month} ${date.getDate()}, ${date.getFullYear()}`;
}

/**
 * The end of a path, for a one-line cell: `…/m4code/src`. The full path stays in a tooltip, so the row never
 * has to scroll sideways.
 */
export function pathTail(path: string, keep = 2): string {
  const segments = path.replaceAll("\\", "/").split("/").filter((segment) => segment.length > 0);
  if (segments.length <= keep) return segments.join("/");
  return `…/${segments.slice(segments.length - keep).join("/")}`;
}

/** The first line of a prompt that has something on it, for a one-line preview. */
export function firstLine(text: string): string {
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length > 0) return trimmed;
  }
  return "";
}
