export interface RateLimit {
  /** 0.0..=1.0 when known. */
  utilization: number | null;
  /** Unix seconds. */
  resets_at: number | null;
  /** When m4code observed this value. */
  seen_at: number;
}

export interface UsageLimits {
  five_hour: RateLimit | null;
  seven_day: RateLimit | null;
}
