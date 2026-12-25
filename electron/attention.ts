/**
 * Whether the user is at the computer, which is what the shell reports to the host as `host.visibility`. The main
 * process knows both the window focus and the OS idle and lock state, so it reports them itself rather than waiting
 * on the page; idleness passes without an event, so the caller also refreshes on a timer.
 */

/** The idle threshold behind `active`: five minutes, in the seconds `powerMonitor.getSystemIdleState` takes. */
export const IDLE_SECONDS = 300;

/** How often the idle state is read again, since going idle raises no event. */
export const REFRESH_MS = 15_000;

export type IdleState = "active" | "idle" | "locked" | "unknown";

/** What the shell reports to the host as `host.visibility`. */
export interface AttentionState {
  /** The window is in front *and* the user is active: no notice of any kind while the user is looking at the app.
   * Walking away from a focused window (idle or locked) reads as not visible, so the phone still hears it. */
  readonly visible: boolean;
  /** The user is at the computer: the desktop shows the notice and the phone stays quiet. */
  readonly active: boolean;
}

export interface AttentionNeeds {
  /** Whether the window is in front. */
  readonly focused: () => boolean;
  /** The OS idle state at the `IDLE_SECONDS` threshold. */
  readonly idleState: () => IdleState;
}

export class Attention {
  readonly #needs: AttentionNeeds;
  #locked = false;
  #last: AttentionState | null = null;
  readonly #listeners = new Set<() => void>();

  constructor(needs: AttentionNeeds) {
    this.#needs = needs;
  }

  current(): AttentionState {
    const active = !this.#locked && this.#needs.idleState() === "active";
    // In front only counts while active: a focused window the user walked away from must not hold the phone push
    // back, and the shell's own notice check reads this same value.
    return { visible: this.#needs.focused() && active, active };
  }

  /** The screen locked or unlocked, which changes whether the user is at the computer at once. */
  lock(locked: boolean): void {
    this.#locked = locked;
    this.refresh();
  }

  /** Re-read the sources — on window focus and blur, on lock changes, and on the timer. */
  refresh(): void {
    const next = this.current();
    const last = this.#last;
    this.#last = next;
    // The first read tells too: a change may have happened since a listener last heard the state.
    if (last !== null && last.visible === next.visible && last.active === next.active) return;
    for (const listener of this.#listeners) listener();
  }

  onChange(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  }
}
