import { isDeepStrictEqual } from "node:util";

import { Effect } from "effect";

import type { UpdateCommand, UpdateState } from "@/protocol/UpdateState";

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

/**
 * What this host's desktop shell says about m4code's own updates, and the commands the host sends it. The shell reports
 * state over `update.report`; the host asks it to check, install or cancel by publishing an `updateCommand` event to the
 * shell's socket and waiting for a report that names the command's `requestId`.
 */
export class UpdateController {
  readonly #events: EventBus;
  readonly #onChanged: () => void;
  readonly #checkTimeoutMs: number;
  readonly #actionTimeoutMs: number;
  #state: UpdateState;
  #shellConnection: string | null = null;
  readonly #pending = new Map<string, PendingCommand>();
  #orphanTimer: ReturnType<typeof setTimeout> | null = null;
  #stamp = 0;

  constructor(needs: {
    events: EventBus;
    onChanged: () => void;
    version?: string;
    checkTimeoutMs?: number;
    actionTimeoutMs?: number;
  }) {
    this.#events = needs.events;
    this.#onChanged = needs.onChanged;
    this.#checkTimeoutMs = needs.checkTimeoutMs ?? 600_000;
    this.#actionTimeoutMs = needs.actionTimeoutMs ?? 30_000;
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

  get state(): UpdateState {
    return this.#state;
  }

  /** A monotonic stamp for host-synthesized transitions, so peers can order them against shell reports. */
  #nextStamp(): number {
    return ++this.#stamp;
  }

  #clearOrphanTimer(): void {
    if (this.#orphanTimer !== null) {
      clearTimeout(this.#orphanTimer);
      this.#orphanTimer = null;
    }
  }

  #publish(state: UpdateState): void {
    this.#state = state;
    this.#events.publish({ type: "update", update: state });
    this.#onChanged();
  }

  report(connection: string, state: UpdateState, replyTo?: string | null, replyError?: string | null): void {
    this.#shellConnection = connection;
    // A shell that reconnects is alive again: an orphaned "installing" no longer needs its reset timer.
    this.#clearOrphanTimer();
    if (!isDeepStrictEqual(state, this.#state)) {
      this.#publish(state);
    }
    if (replyTo != null) {
      const pending = this.#pending.get(replyTo);
      // Only the socket the command was sent to may settle it.
      if (pending !== undefined && pending.connection === connection) {
        clearTimeout(pending.timer);
        this.#pending.delete(replyTo);
        if (typeof replyError === "string" && replyError !== "") pending.reject(refuse("failed", replyError));
        else pending.resolve(state);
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
      this.#publish({ ...this.#state, canUpdate: false, updatedAt: this.#nextStamp() });
      this.#clearOrphanTimer();
      this.#orphanTimer = setTimeout(() => {
        this.#orphanTimer = null;
        if (this.#shellConnection === null && this.#state.status === "installing") {
          this.#publish({ ...this.#state, status: "idle", updatedAt: this.#nextStamp() });
        }
      }, INSTALLING_ORPHAN_MS);
      this.#orphanTimer.unref();
    } else if (this.#state.canUpdate) {
      this.#publish({ ...this.#state, canUpdate: false, status: "idle", waitingSessions: 0, updatedAt: this.#nextStamp() });
    }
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
