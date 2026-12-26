import { isDeepStrictEqual } from "node:util";

import { Effect } from "effect";

import type { Harness } from "@/protocol/Harness";
import type { HarnessUpdateState, UpdateCommand, UpdateState } from "@/protocol/UpdateState";

import { refuse, type RpcError } from "../base/errors.ts";
import { v7 } from "../base/uuid.ts";
import { VERSION } from "../base/version.ts";
import type { EventBus } from "./events.ts";

interface PendingCommand {
  readonly connection: string;
  readonly action: UpdateCommand;
  readonly timer: ReturnType<typeof setTimeout>;
  readonly resolve: (state: UpdateState) => void;
  readonly reject: (error: RpcError) => void;
}

/** How long an orphaned "installing" state survives without a shell reconnect before it resets to idle. */
const INSTALLING_ORPHAN_MS = 60_000;

/** The app fields of an update state: what the desktop shell reports and owns. */
type AppFields = Omit<UpdateState, "harnesses" | "updatedAt">;

const appFieldsOf = (state: UpdateState): AppFields => ({
  canUpdate: state.canUpdate,
  version: state.version,
  status: state.status,
  availableVersion: state.availableVersion,
  waitingSessions: state.waitingSessions,
  error: state.error,
  checkedAt: state.checkedAt,
});

/** The entry without its stamp, for comparing two reports of the same harness. */
const unstamped = (entry: HarnessUpdateState): Omit<HarnessUpdateState, "updatedAt"> => {
  const copy = { ...entry };
  delete copy.updatedAt;
  return copy;
};

/**
 * What this host knows about updates: the app fields its desktop shell reports over `update.report`, the coding-agent
 * CLI states the host owns itself, and the commands the host sends the shell. The host asks the shell to check, install
 * or cancel by publishing an `updateCommand` event to the shell's socket and waiting for a report that names the
 * command's `requestId`. Shell reports never touch the host-owned harness states.
 */
export class UpdateController {
  readonly #events: EventBus;
  readonly #onChanged: () => void;
  readonly #checkTimeoutMs: number;
  readonly #actionTimeoutMs: number;
  #state: AppFields;
  /** The host-owned coding-agent update states; a shell report never clobbers these. */
  readonly #harnesses = new Map<Harness, HarnessUpdateState>();
  #shellConnection: string | null = null;
  readonly #pending = new Map<string, PendingCommand>();
  #orphanTimer: ReturnType<typeof setTimeout> | null = null;
  readonly #now: () => number;
  #lastStamp: number;

  constructor(needs: {
    events: EventBus;
    onChanged: () => void;
    version?: string;
    checkTimeoutMs?: number;
    actionTimeoutMs?: number;
    now?: () => number;
  }) {
    this.#events = needs.events;
    this.#onChanged = needs.onChanged;
    this.#checkTimeoutMs = needs.checkTimeoutMs ?? 600_000;
    this.#actionTimeoutMs = needs.actionTimeoutMs ?? 30_000;
    this.#now = needs.now ?? Date.now;
    // The initial state carries the current time, so a restarted host's first state orders after what a peer
    // recorded from the previous run.
    this.#lastStamp = this.#now();
    this.#state = {
      canUpdate: false,
      version: needs.version ?? VERSION,
      status: "idle",
      availableVersion: null,
      waitingSessions: 0,
      error: null,
      checkedAt: null,
    };
  }

  /** The whole state: the shell's app fields, the host-owned harness states sorted by harness, and the host's stamp. */
  get state(): UpdateState {
    const harnesses = [...this.#harnesses.values()].sort((a, b) =>
      a.harness < b.harness ? -1 : a.harness > b.harness ? 1 : 0,
    );
    return {
      ...this.#state,
      ...(harnesses.length > 0 ? { harnesses } : {}),
      updatedAt: this.#lastStamp,
    };
  }

  /**
   * A monotonic stamp for every transition this host publishes, so peers can order them. Epoch-based so a restarted
   * host's stamps still order after what a peer recorded before the restart.
   */
  #nextStamp(): number {
    return (this.#lastStamp = Math.max(this.#lastStamp + 1, this.#now()));
  }

  #clearOrphanTimer(): void {
    if (this.#orphanTimer !== null) {
      clearTimeout(this.#orphanTimer);
      this.#orphanTimer = null;
    }
  }

  /** Publishes the current whole state and notes the change. */
  #publish(): void {
    this.#events.publish({ type: "update", update: this.state });
    this.#onChanged();
  }

  report(connection: string, state: UpdateState, replyTo?: string | null, replyError?: string | null): void {
    this.#shellConnection = connection;
    // A shell that reconnects is alive again: an orphaned "installing" no longer needs its reset timer.
    this.#clearOrphanTimer();
    // The shell owns the app fields only: its `harnesses` and `updatedAt` are ignored, so a report never clobbers
    // host-managed harness state or the host's own stamp.
    const appFields = appFieldsOf(state);
    if (!isDeepStrictEqual(appFields, this.#state)) {
      this.#state = appFields;
      this.#nextStamp();
      this.#publish();
    }
    if (replyTo != null) {
      const pending = this.#pending.get(replyTo);
      // Only the socket the command was sent to may settle it.
      if (pending !== undefined && pending.connection === connection) {
        clearTimeout(pending.timer);
        this.#pending.delete(replyTo);
        if (typeof replyError === "string" && replyError !== "") pending.reject(refuse("failed", replyError));
        else pending.resolve(this.state);
      }
    }
  }

  disconnect(connection: string): void {
    if (connection !== this.#shellConnection) return;
    this.#shellConnection = null;
    // Every command bound to this socket fails: the shell is gone and cannot answer. An install the shell already
    // acknowledged was settled by its `replyTo` report before the disconnect, so nothing is resolved here.
    for (const [requestId, pending] of this.#pending) {
      if (pending.connection !== connection) continue;
      clearTimeout(pending.timer);
      this.#pending.delete(requestId);
      pending.reject(refuse("failed", "The desktop shell disconnected."));
    }
    if (this.#state.status === "installing") {
      // The shell went away mid-install: keep "installing" so clients see "Restarting…", but no shell means no
      // updates, and a bounded timer resets the status if the shell never reconnects.
      this.#state = { ...this.#state, canUpdate: false };
      this.#nextStamp();
      this.#publish();
      this.#clearOrphanTimer();
      this.#orphanTimer = setTimeout(() => {
        this.#orphanTimer = null;
        if (this.#shellConnection === null && this.#state.status === "installing") {
          this.#state = { ...this.#state, status: "idle" };
          this.#nextStamp();
          this.#publish();
        }
      }, INSTALLING_ORPHAN_MS);
      this.#orphanTimer.unref();
    } else if (this.#state.canUpdate) {
      this.#state = { ...this.#state, canUpdate: false, status: "idle", waitingSessions: 0 };
      this.#nextStamp();
      this.#publish();
    }
  }

  /** Stores one harness's update state with a fresh monotonic stamp, publishing when anything but the stamp changed. */
  setHarness(entry: HarnessUpdateState): void {
    const previous = this.#harnesses.get(entry.harness);
    if (previous !== undefined && isDeepStrictEqual(unstamped(previous), unstamped(entry))) return;
    this.#harnesses.set(entry.harness, { ...entry, updatedAt: this.#nextStamp() });
    this.#publish();
  }

  /** Drops a harness's update state, for a CLI that is no longer installed. */
  removeHarness(harness: Harness): void {
    if (!this.#harnesses.delete(harness)) return;
    this.#nextStamp();
    this.#publish();
  }

  harnessState(harness: Harness): HarnessUpdateState | null {
    return this.#harnesses.get(harness) ?? null;
  }

  command(action: UpdateCommand): Effect.Effect<UpdateState, RpcError> {
    return Effect.suspend(() => {
      const shell = this.#shellConnection;
      if (shell === null || !this.#state.canUpdate) {
        return refuse("unsupported", "Updates require an installed m4code desktop app on this machine.");
      }
      const requestId = v7();
      const timeoutMs = action === "check" ? this.#checkTimeoutMs : this.#actionTimeoutMs;
      return Effect.callback<UpdateState, RpcError>((resume) => {
        const timer = setTimeout(() => {
          this.#pending.delete(requestId);
          resume(Effect.fail(refuse("failed", `The desktop shell did not answer the update ${action} in time.`)));
        }, timeoutMs);
        this.#pending.set(requestId, {
          connection: shell,
          action,
          timer,
          resolve: (state) => resume(Effect.succeed(state)),
          reject: (error) => resume(Effect.fail(error)),
        });
        this.#events.publishTo({ type: "updateCommand", command: action, requestId }, shell);
        return Effect.sync(() => {
          const pending = this.#pending.get(requestId);
          if (pending !== undefined) {
            clearTimeout(pending.timer);
            this.#pending.delete(requestId);
          }
        });
      });
    });
  }
}
