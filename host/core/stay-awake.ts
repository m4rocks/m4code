import type { Event } from "@/protocol/Event";

import { isBusy } from "./sessions.ts";

/** How long after the last turn the computer is let go: time to send the notice that it ended, and for a turn that
 * follows another to start. */
const LINGER_MS = 60_000;

export interface StayAwakeNeeds {
  /** The user's setting. */
  readonly allowed: () => boolean;
  /** Take the computer's wake lock, or let it go. Asked only when that changes. */
  readonly hold: (on: boolean) => void;
}

/** Keeps the computer awake while a session is at work or waits on the user, and lets it sleep when all are at rest. */
export class StayAwake {
  readonly #needs: StayAwakeNeeds;
  readonly #busy = new Set<string>();
  #held = false;
  #letGo: ReturnType<typeof setTimeout> | null = null;

  constructor(needs: StayAwakeNeeds) {
    this.#needs = needs;
  }

  hear(event: Event): void {
    if (event.type !== "thread" && event.type !== "threadRemoved") return;
    const id = event.type === "thread" ? event.thread.id : event.id;
    const busy = event.type === "thread" && event.thread.closedAt === null && isBusy(event.thread.status);
    if (busy === this.#busy.has(id)) return;
    if (busy) this.#busy.add(id);
    else this.#busy.delete(id);
    this.refresh();
  }

  /** The sessions at work or the setting changed. */
  refresh(): void {
    const allowed = this.#needs.allowed();
    if (allowed && this.#busy.size === 0 && this.#held) {
      this.#letGo ??= setTimeout(() => this.#set(false), LINGER_MS);
      return;
    }
    this.#set(allowed && this.#busy.size > 0);
  }

  /** The host is on its way out, and the lock goes with it. */
  close(): void {
    if (this.#letGo !== null) clearTimeout(this.#letGo);
    this.#letGo = null;
  }

  #set(on: boolean): void {
    this.close();
    if (on === this.#held) return;
    this.#held = on;
    this.#needs.hold(on);
  }
}
