import type { Permission } from "@/protocol/Permission";

import type { Adapter } from "./adapter.ts";

/** The three permission modes every harness shares, and how each adapter runs them. */

export const PERMISSIONS: readonly Permission[] = ["read-only", "auto", "full-access"];

export const PERMISSION_LABELS: Readonly<Record<Permission, string>> = {
  "read-only": "Read-only",
  auto: "Auto",
  "full-access": "Full Access",
};

/** How an adapter runs one permission mode. */
export type Mode =
  /** The agent's own mode with this id. */
  | { readonly native: string }
  /** The agent's ordinary prompting mode with this id, with the host answering yes to every prompt while the user has
   * picked this permission. For an agent with no mode that skips its prompts. */
  | { readonly hostApproved: string }
  /** The harness cannot run this permission; the sentence says why. */
  | { readonly unavailable: string };

export interface Modes extends Readonly<Record<Permission, Mode>> {
  /** Older or neighbouring native ids that sessions may still report, and the permission each stands for. */
  readonly aliases: Readonly<Record<string, Permission>>;
}

/** The agent mode a session runs in for this permission. */
export function nativeMode(adapter: Adapter, permission: Permission): string | null {
  const mode = adapter.modes[permission];
  if ("native" in mode) return mode.native;
  return "hostApproved" in mode ? mode.hostApproved : null;
}

export function isHostApproved(adapter: Adapter, permission: Permission): boolean {
  return "hostApproved" in adapter.modes[permission];
}

/**
 * The permission a native mode id stands for. A mode the host has to approve for is only the fallback, so an id shared
 * with a native mode (OpenCode's `build`) reads as the native one.
 */
export function permissionOf(adapter: Adapter, id: string): Permission | null {
  if (id === "read_only" || id === "readOnly") return "read-only";
  const { aliases } = adapter.modes;
  if (Object.hasOwn(aliases, id)) return aliases[id] ?? null;
  const own = PERMISSIONS.find((permission) => {
    const mode = adapter.modes[permission];
    return "native" in mode && mode.native === id;
  });
  return own ?? PERMISSIONS.find((permission) => nativeMode(adapter, permission) === id) ?? null;
}

/**
 * The native mode id to switch to, or why the harness cannot run this permission. `modes` is what the agent last
 * reported; until it has, every mode the adapter maps counts.
 */
export function availableMode(
  adapter: Adapter,
  permission: Permission,
  modes: readonly (readonly [id: string, name: string])[],
): { readonly id: string } | { readonly refusal: string } {
  const mode = adapter.modes[permission];
  if ("unavailable" in mode) return { refusal: mode.unavailable };
  const id = "native" in mode ? mode.native : mode.hostApproved;
  if (modes.length === 0 || modes.some(([reported]) => reported === id)) return { id };
  return { refusal: `${adapter.name} no longer reports its ${id} mode.` };
}

/** The permissions a harness can run now. */
export function offeredPermissions(adapter: Adapter, modes: readonly (readonly [string, string])[]): Permission[] {
  return PERMISSIONS.filter((permission) => "id" in availableMode(adapter, permission, modes));
}

/**
 * Whether the session's agent runs inside a write block. A read-only session of an agent with its own sandbox keeps that
 * one, which already lets it write nothing.
 */
export const needsBlock = (adapter: Pick<Adapter, "ownSandbox">, projectOnly: boolean | undefined, permission: Permission | null): boolean =>
  projectOnly === true && !(adapter.ownSandbox !== null && permission === "read-only");
