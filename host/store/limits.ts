export interface RateLimit {
  /** 0.0..=1.0 when known. */
  utilization: number | null;
  /** Unix seconds. */
  resets_at: number | null;
  /** When m4code observed this value. */
  seen_at: number;
  /** The window's length, for one whose length changes: a month. */
  minutes?: number | null;
}

export interface UsageLimits {
  five_hour: RateLimit | null;
  seven_day: RateLimit | null;
  /** A monthly allowance, which not every plan has. */
  subscription_month?: RateLimit | null;
}
