import { Effect } from "effect";

/**
 * One answer for one asker. Whoever has to answer can see that the asker stopped waiting, and an asker always hears
 * something: null when the answer can no longer come.
 */
export class OneShot<T> {
  #answer: { readonly value: T | null } | null = null;
  #listener: ((value: T | null) => void) | null = null;
  #closed = false;

  /** Nobody waits any more. */
  get isClosed(): boolean {
    return this.#closed;
  }

  /** Answer it. False when nobody waits or it was answered already. */
  send(value: T): boolean {
    return this.#settle(value);
  }

  /** Give up on answering. */
  drop(): void {
    this.#settle(null);
  }

  #settle(value: T | null): boolean {
    if (this.#answer !== null || this.#closed) return false;
    this.#answer = { value };
    this.#listener?.(value);
    return true;
  }

  /** The answer, or null when it was dropped. Interrupting this is how an asker stops waiting. */
  readonly wait: Effect.Effect<T | null> = Effect.callback<T | null>((resume) => {
    const hear = (value: T | null) => resume(Effect.succeed(value));
    if (this.#answer !== null) {
      hear(this.#answer.value);
      return;
    }
    this.#listener = hear;
    return Effect.sync(() => {
      this.#closed = true;
      this.#listener = null;
    });
  });
}
