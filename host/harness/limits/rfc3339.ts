const RFC3339 = /^(\d{4})-(\d\d)-(\d\d)[Tt ](\d\d):(\d\d):(\d\d)(\.\d+)?([Zz]|[+-]\d\d:\d\d)$/;

/** `2026-10-05T14:10:53.395Z` as unix seconds, or null for anything else. */
export function parseRfc3339(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const parts = RFC3339.exec(value);
  if (parts === null) return null;
  const [year, month, day, hour, minute, second] = parts.slice(1, 7).map(Number) as [number, number, number, number, number, number];
  // `Date` rolls a day that does not exist over into the next month.
  const real = new Date(Date.UTC(year, month - 1, day)).getUTCDate() === day;
  if (!real || month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) return null;
  const at = Date.parse(value);
  return Number.isNaN(at) ? null : Math.floor(at / 1000);
}

/**
 * How long the subscription month ending at `resetsAt` (milliseconds) is. A billing month runs from the renewal day
 * last month to that day this month, or the month's last day when it is shorter. So the start follows from the reset,
 * except for a reset on the last day of a month shorter than 31 days, which several renewal days share: null then.
 */
export function monthMinutes(resetsAt: number): number | null {
  const reset = new Date(resetsAt);
  const [year, month, day] = [reset.getUTCFullYear(), reset.getUTCMonth(), reset.getUTCDate()];
  const last = (of: number) => new Date(Date.UTC(year, of + 1, 0)).getUTCDate();
  if (day === last(month) && day < 31) return null;
  const start = new Date(resetsAt);
  start.setUTCFullYear(year, month - 1, Math.min(day, last(month - 1)));
  return Math.round((resetsAt - start.getTime()) / 60_000);
}
