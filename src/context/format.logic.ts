/**
 * How the right sidebar writes numbers and times. Pure and locale-independent, so a test and the panel agree
 * and a screenshot does not move with the machine's locale.
 */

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

export function firstLine(text: string): string {
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length > 0) return trimmed;
  }
  return "";
}
