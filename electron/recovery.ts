/** How often something that crashed is brought back, so a broken install cannot spin in a tight loop. */

export const RECOVERY_WINDOW_MS = 60_000;
export const MAX_RECOVERIES = 3;

/** Allows `max` recoveries in any `windowMs`. */
export class RecoveryBudget {
  readonly #recent: number[] = [];
  readonly #max: number;
  readonly #windowMs: number;

  constructor(max: number = MAX_RECOVERIES, windowMs: number = RECOVERY_WINDOW_MS) {
    this.#max = max;
    this.#windowMs = windowMs;
  }

  /** The wait before this recovery, doubling with each one still counted; null when there have been too many. */
  next(now: number, firstDelayMs: number): number | null {
    while (this.#recent.length > 0 && now - this.#recent[0]! >= this.#windowMs) this.#recent.shift();
    if (this.#recent.length >= this.#max) return null;
    this.#recent.push(now);
    return firstDelayMs * 2 ** (this.#recent.length - 1);
  }

  clear(): void {
    this.#recent.length = 0;
  }
}
