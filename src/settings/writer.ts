import { toast } from "sonner";

import type { JsonValue } from "@/protocol/serde_json/JsonValue";
import { api, connectedHostIds } from "@/runtime/api";
import { useAppStore } from "@/runtime/store";

import { applyTheme, type Theme } from "./settings.logic";

/**
 * Settings that sync across every connected device (matches `SHARED_SETTINGS` in `host/peers/sync.ts`).
 * Machine-local settings (`shell`, `editor`, `claude_path`, harnesses) stay strictly on their own host.
 */
const SHARED_SETTING_PATHS = new Set<string>([
  "client.theme",
  "client.favoriteModels",
  "client.intelligence",
  "usage_display",
  "harness",
  "new_session.model",
  "new_session.effort",
  "new_session.permission_mode",
  "text_generation_model",
  "architecture_model",
  "advisor_model",
  "scout_model",
  "review_model",
  "auto_compact",
  "idle_compact",
  "auto_compact_k",
  "follow_up",
  "limit_policy",
  "disable_agent_attribution",
  "notify_finished",
  "notify_needs_you",
  "notify_failed",
  "notify_limited",
  "notify_model_on_limit",
  "remove_merged_worktrees",
  "auto_close_github",
  "scale",
  "chrome_default",
]);

function setJsonPath(root: JsonValue | null, segments: string[], value: JsonValue): JsonValue {
  const [head, ...tail] = segments;
  if (head === undefined) return value;
  const base =
    root !== null && typeof root === "object" && !Array.isArray(root)
      ? (root as Record<string, JsonValue | undefined>)
      : {};
  if (tail.length === 0) {
    return { ...base, [head]: value };
  }
  return {
    ...base,
    [head]: setJsonPath(base[head] ?? null, tail, value),
  };
}

function applyEntries(root: JsonValue | null, entries: ReadonlyArray<readonly [string, JsonValue]>): JsonValue {
  let next = root;
  for (const [path, value] of entries) {
    const segments = segmentsOf(path);
    next = setJsonPath(next, segments, value);
  }
  return next;
}

const segmentsOf = (path: string): string[] => path.split(".").filter((part) => part.length > 0);

function readPath(root: JsonValue | null, segments: string[]): JsonValue | undefined {
  let at: JsonValue | null | undefined = root;
  for (const segment of segments) {
    if (at === null || typeof at !== "object" || Array.isArray(at)) return undefined;
    at = (at as Record<string, JsonValue | undefined>)[segment];
  }
  return at;
}

/** `root` without the setting at `segments`, nor the groups that writing it made and left empty. */
function withoutPath(root: JsonValue | null, before: JsonValue | null, segments: string[]): JsonValue | null {
  const [head, ...tail] = segments;
  if (head === undefined || root === null || typeof root !== "object" || Array.isArray(root)) return root;
  const { [head]: child, ...rest } = root as Record<string, JsonValue>;
  if (tail.length === 0 || child === undefined) return rest;
  const held = readPath(before, [head]);
  const left = withoutPath(child, held ?? null, tail);
  const emptied = held === undefined && left !== null && typeof left === "object" && Object.keys(left).length === 0;
  return emptied ? rest : { ...rest, [head]: left };
}

/** Puts back what `entries` replaced in `before`, except where a later write or the host has already changed it. */
function revertEntries(root: JsonValue | null, before: JsonValue | null, entries: ReadonlyArray<readonly [string, JsonValue]>): JsonValue | null {
  let next = root;
  for (const [path, value] of entries) {
    const segments = segmentsOf(path);
    if (JSON.stringify(readPath(next, segments)) !== JSON.stringify(value)) continue;
    const held = readPath(before, segments);
    next = held === undefined ? withoutPath(next, before, segments) : setJsonPath(next, segments, held);
  }
  return next;
}

/** Optimistically updates settings in the store so toggles and selects respond without waiting for a host round-trip. */
function patchSettingsOptimistic(
  entries: ReadonlyArray<readonly [string, JsonValue]>,
  hostIds: string[] | null,
): () => void {
  const before = useAppStore.getState();
  const prevTop = before.settings;
  const prevEnvs = new Map<string, JsonValue | null>();
  const nextTop = applyEntries(prevTop, entries);

  useAppStore.setState((state) => {
    const envKeys = Object.keys(state.environments);
    if (envKeys.length === 0) {
      return { settings: nextTop };
    }
    const targets =
      hostIds !== null
        ? hostIds.filter((id) => state.environments[id] !== undefined)
        : state.primaryHostId && state.environments[state.primaryHostId] !== undefined
          ? [state.primaryHostId]
          : [];
    if (targets.length === 0) {
      return { settings: nextTop };
    }
    const environments = { ...state.environments };
    for (const id of targets) {
      const env = environments[id]!;
      prevEnvs.set(id, env.settings);
      environments[id] = { ...env, settings: applyEntries(env.settings, entries) };
    }
    const primaryUpdated = state.primaryHostId !== null && targets.includes(state.primaryHostId);
    return {
      environments,
      ...(primaryUpdated ? { settings: environments[state.primaryHostId!]!.settings } : {}),
    };
  });

  return () => {
    useAppStore.setState((state) => {
      if (prevEnvs.size === 0) {
        return { settings: revertEntries(state.settings, prevTop, entries) };
      }
      const environments = { ...state.environments };
      let changed = false;
      for (const [id, prevSetting] of prevEnvs) {
        const env = environments[id];
        if (env !== undefined) {
          environments[id] = { ...env, settings: revertEntries(env.settings, prevSetting, entries) };
          changed = true;
        }
      }
      if (!changed) return {};
      const primary = state.primaryHostId ? environments[state.primaryHostId] : undefined;
      return {
        environments,
        ...(primary ? { settings: primary.settings } : {}),
      };
    });
  };
}

function writeBatch(
  entries: ReadonlyArray<readonly [string, JsonValue]>,
  shared: boolean,
  hostId?: string | null,
): void {
  if (entries.length === 0) return;
  const send = (target?: string | null) =>
    entries.length === 1
      ? api.setSettings(entries[0]![0], entries[0]![1], target)
      : api.setSettingsBatch(
          entries.map(([path, value]) => ({ path, value })),
          target,
        );
  const connected = shared ? connectedHostIds() : [];
  const rollback = patchSettingsOptimistic(entries, connected.length > 0 ? connected : hostId && !shared ? [hostId] : null);
  void Promise.allSettled(connected.length > 1 ? connected.map(send) : [send(hostId)]).then((outcomes) => {
    const failed = outcomes.filter((outcome) => outcome.status === "rejected");
    if (failed.length === outcomes.length) {
      rollback();
      toast.error("That setting was not saved", { description: String(failed[0]?.reason) });
    } else if (failed.length > 0) {
      toast.warning("Saved on some devices", {
        description: `${failed.length} ${failed.length === 1 ? "device" : "devices"} could not be reached right now and will catch up when reconnected.`,
      });
    }
  });
}

/**
 * Writes one or more settings atomically and reports a refusal.
 * - Shared settings fan out to every connected host (and each host propagates via LWW timestamps to offline/indirect
 *   peers in the mesh).
 * - Machine-local settings write only to `hostId` (defaulting to the primary host).
 */
export function writeSettings(
  entries: ReadonlyArray<readonly [string, JsonValue]>,
  hostId?: string | null,
): void {
  const shared = entries.filter(([path]) => SHARED_SETTING_PATHS.has(path));
  const local = entries.filter(([path]) => !SHARED_SETTING_PATHS.has(path));
  writeBatch(shared, true, hostId);
  writeBatch(local, false, hostId);
}

export function writeSetting(path: string, value: JsonValue, hostId?: string | null): void {
  writeSettings([[path, value]], hostId);
}

/**
 * The theme is drawn by this window as well as stored, so it changes before the host answers. Every other connected
 * device and client follows via fan-out and host peer sync.
 */
export function chooseTheme(theme: Theme): void {
  applyTheme(theme);
  writeSetting("client.theme", theme);
}
