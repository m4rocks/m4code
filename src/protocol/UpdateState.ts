// The protocol types: edited by hand, shared by the host and the client.

export type UpdateStatus = "idle" | "checking" | "ready" | "waitingForIdle" | "installing" | "error";

export type UpdateCommand = "check" | "install" | "cancel";

/**
 * What a host's desktop shell knows about m4code's own updates.
 */
export type UpdateState = {
  /** Whether a packaged desktop shell is attached and can self-update this host. */
  canUpdate: boolean,
  /** The running app or host version (e.g. "1.0.0-beta.10"). */
  version: string,
  status: UpdateStatus,
  /** Downloaded and verified version ready to install, if any. */
  availableVersion: string | null,
  /** Number of active sessions blocking a deferred install (`waitingForIdle`), or 0. */
  waitingSessions: number,
  /** Last check or install error, if any. */
  error: string | null,
  /** Epoch ms of the last update check or state change, if known. */
  checkedAt: number | null,
  /** Monotonic per-host timestamp (epoch ms) for ordering update reports across sync and RPC replies. */
  updatedAt?: number,
};

/**
 * Per-host outcome from a fleet-wide `update.checkAll` or `update.installAll` call.
 */
export type UpdateActionResult =
  | { ok: true, state: UpdateState, }
  | { ok: false, error: string, };
