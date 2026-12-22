import type { Harness } from "@/protocol/Harness";
import type { HarnessActionTerminal } from "@/protocol/HarnessActionTerminal";
import type { HarnessConfig } from "@/protocol/HarnessConfig";
import type { HarnessModelRow } from "@/protocol/HarnessModelRow";
import { call, registerTerminalHost } from "@/runtime/api";

/**
 * Settings → Harnesses. Strictly per-device: every method targets `hostId` (defaulting to the primary host) so
 * harness availability and paths never sync across machines.
 */

/** Everything the page shows for one harness: its models, its switches and what the adapter declares. */
export function readHarness(harness: Harness, hostId?: string | null): Promise<HarnessConfig> {
  return call<HarnessConfig>("harness.config", { harness }, hostId);
}

/** Ask every enabled harness for its models again; the answers arrive as a `harnesses` event. */
export function refreshHarnesses(hostId?: string | null): Promise<unknown> {
  return call<unknown>("harness.doctor", {}, hostId);
}

/** One write of the page, as a settings path and the value it takes. */
export function writeHarness(
  harness: Harness,
  path: string,
  value: unknown,
  hostId?: string | null,
): Promise<null> {
  return call<null>("harness.set", { harness, path, value }, hostId);
}

/** The models picker's rows: what the adapter offers, then any ticked id it no longer offers. */
export function readHarnessModels(harness: Harness, hostId?: string | null): Promise<HarnessModelRow[]> {
  return call<HarnessModelRow[]>("harness.models", { harness }, hostId);
}

/** The ticked models. No list means every model is on, which is how an untouched harness is stored. */
export function writeHarnessModels(
  harness: Harness,
  picked: string[],
  hostId?: string | null,
): Promise<null> {
  return call<null>("harness.setModels", { harness, picked }, hostId);
}

/** Starts one of a harness's commands in a live PTY terminal on the target host. */
async function openTerminal(method: string, params: Record<string, unknown>, hostId?: string | null): Promise<HarnessActionTerminal> {
  const opened = await call<HarnessActionTerminal>(method, params, hostId);
  registerTerminalHost(opened.terminalId, hostId);
  return opened;
}

/** Install a coding agent's CLI globally. */
export function installHarness(harness: Harness, size: { cols?: number; rows?: number } = {}, hostId?: string | null) {
  return openTerminal("harness.install", { harness, ...size }, hostId);
}

/** Start a coding agent's interactive sign-in flow (optionally signing out first). */
export function signInHarness(
  harness: Harness,
  options: { switchAccount?: boolean; cols?: number; rows?: number } = {},
  hostId?: string | null,
) {
  return openTerminal("harness.signIn", { harness, ...options }, hostId);
}

/** Sign out of a coding agent's CLI on the target host. */
export function signOutHarness(harness: Harness, hostId?: string | null): Promise<null> {
  return call<null>("harness.signOut", { harness }, hostId);
}
