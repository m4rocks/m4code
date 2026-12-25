import { Semaphore } from "effect";

/**
 * Sessions whose queue waits for deferred work (a queued handoff, a worktree switch) that has to happen between the turn
 * running now and the next one. Counted, since both can be waiting at once.
 */
export class QueueHoldCounts {
  readonly #holds = new Map<string, number>();

  /** Keeps a session's queue from sending anything until a matching `release`. */
  hold(threadId: string): void {
    this.#holds.set(threadId, (this.#holds.get(threadId) ?? 0) + 1);
  }

  /** Lifts one hold. A session does this as it takes its `release` command; anything else only when no session will. */
  release(threadId: string): void {
    const count = this.#holds.get(threadId);
    if (count === undefined) return;
    if (count === 1) this.#holds.delete(threadId);
    else this.#holds.set(threadId, count - 1);
  }

  clear(threadId: string): void {
    this.#holds.delete(threadId);
  }

  held(threadId: string): boolean {
    return this.#holds.has(threadId);
  }
}

/** Queued messages someone waits on a reply to, with the entry their turn began at once the session sends them. */
export class WatchedSends {
  readonly #sends = new Map<string, number | null>();

  watch(messageId: string): void {
    this.#sends.set(messageId, null);
  }

  /** Records where a watched message's turn began. Messages nobody watches are not kept. */
  note(messageId: string, entryIndex: number): void {
    if (this.#sends.has(messageId)) this.#sends.set(messageId, entryIndex);
  }

  sentAt(messageId: string): number | null {
    return this.#sends.get(messageId) ?? null;
  }

  unwatch(messageId: string): void {
    this.#sends.delete(messageId);
  }
}

/** One lock for each session, held while it changes its harness or its folder, which each stop its agent and start it
 * again. */
export class PlaceLocks {
  readonly #locks = new Map<string, Semaphore.Semaphore>();

  of(threadId: string): Semaphore.Semaphore {
    let lock = this.#locks.get(threadId);
    if (lock === undefined) {
      lock = Semaphore.makeUnsafe(1);
      this.#locks.set(threadId, lock);
    }
    return lock;
  }

  /** The session is deleted. */
  forget(threadId: string): void {
    this.#locks.delete(threadId);
  }
}
