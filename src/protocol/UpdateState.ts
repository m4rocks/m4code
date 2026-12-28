// The protocol types: edited by hand, shared by the host and the client.
import type { Harness } from "./Harness";

export type UpdateStatus = "idle" | "checking" | "ready" | "waitingForIdle" | "installing" | "error";

export type UpdateCommand = "check" | "install" | "cancel";

export type UpdateTarget = "app" | "harnesses" | "all";

/**
 * What a host knows about one installed coding agent CLI's updates.
 */
export type HarnessUpdateState = {
  harness: Harness,
  /** Human-readable harness name (e.g. "Claude Code"). */
  name: string,
  /** Installed CLI version, or null when unknown. */
  current: string | null,
  /** Latest published version, or null when unchecked or check failed. */
  latest: string | null,
  /** Whether m4code can run the installer for this CLI (false for self-updating CLIs or custom paths). */
  canUpdate: boolean,
  /** True for CLIs that self-update in the background (Antigravity). */
  selfUpdates: boolean,
  status: UpdateStatus,
  /** Active sessions using this harness blocking a deferred install (`waitingForIdle`), or 0. */
  waitingSessions: number,
  /** Last check or install error, if any. */
  error: string | null,
  /** Epoch ms of the last check, if known. */
  checkedAt: number | null,
  /** Monotonic per-host timestamp (epoch ms) for ordering across sync and RPC replies. */
  updatedAt?: number,
};

/**
 * What a host knows about m4code's own updates — reported by its desktop shell, or set by its own updater on a
 * headless Linux server — plus host-owned coding agent CLI updates.
 */
export type UpdateState = {
  /** Whether this host can self-update: a packaged desktop shell is attached, or it is a packaged Linux server running under systemd. */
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
  /** Per-harness CLI update states on this host (omitted or empty if none installed/checked). */
  harnesses?: Array<HarnessUpdateState>,
};

/**
 * Per-host outcome from a fleet-wide `update.checkAll` or `update.installAll` call.
 */
export type UpdateActionResult =
  | { ok: true, state: UpdateState, }
  | { ok: false, error: string, };
