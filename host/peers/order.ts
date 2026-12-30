/** Last-writer-wins ordering shared by peer network membership and shared-state sync. */
export const newer = (ts: number, origin: string, before: number, source: string): boolean =>
  ts > before || (ts === before && origin > source);

export const clampTimestamp = (ts: number, now: number): number =>
  Math.min(ts, Math.min(Number.MAX_SAFE_INTEGER, now + 300_000));
