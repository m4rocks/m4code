/**
 * Between retries after a failed lookup: doubles on each failure up to `most`, so a busy machine is asked again without
 * piling up work.
 */
export const retryWait = (failures: number, first = 15_000, most = 120_000): number =>
  Math.min(first * 2 ** Math.min(failures, 4), most);
