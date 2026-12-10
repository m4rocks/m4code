import { toast } from "sonner";

import type { JsonValue } from "@/protocol/serde_json/JsonValue";
import { api, connectedHostIds } from "@/runtime/api";
import { useAppStore } from "@/runtime/store";

import { applyTheme, type Theme } from "./settings.logic";

/**
 * Settings that sync across every connected device (matches Rust `peers::SHARED_SETTINGS`).
 * Machine-local settings (`shell`, `editor`, `claude_path`, harnesses) stay strictly on their own host.
 */
const SHARED_SETTING_PATHS = new Set<string>([
  "client.theme",
  "usage_display",
  "harness",
  "new_session.model",
  "new_session.effort",
  "new_session.permission_mode",
  "text_generation_model",
  "auto_compact",
  "auto_compact_threshold",
  "follow_up",
  "limit_policy",
  "notify_finished",
  "notify_needs_you",
  "notify_failed",
  "notify_limited",
  "notify_model_on_limit",
  "scale",
  "chrome_default",
]);

export function isSharedSetting(path: string): boolean {
  return SHARED_SETTING_PATHS.has(path);
}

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

/** Optimistically updates a setting in the store so toggles and selects respond without waiting for a host round-trip. */
function patchSettingsOptimistic(path: string, value: JsonValue, hostIds: string[] | null): () => void {
  const segments = path.split(".").filter((part) => part.length > 0);
  const before = useAppStore.getState();
  const prevTop = before.settings;
  const prevEnvs = new Map<string, JsonValue | null>();
  const nextTop = setJsonPath(prevTop, segments, value);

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
      environments[id] = { ...env, settings: setJsonPath(env.settings, segments, value) };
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
        return state.settings === nextTop ? { settings: prevTop } : {};
      }
      const environments = { ...state.environments };
      let changed = false;
      for (const [id, prevSetting] of prevEnvs) {
        const env = environments[id];
        if (env !== undefined) {
          environments[id] = { ...env, settings: prevSetting };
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

/**
 * Writes one setting and reports a refusal.
 * - Shared settings fan out to every connected host (and each host propagates via LWW timestamps to offline/indirect
 *   peers in the mesh).
 * - Machine-local settings write only to `hostId` (defaulting to the primary host).
 */
export function writeSetting(path: string, value: JsonValue, hostId?: string | null): void {
  if (isSharedSetting(path)) {
    const targets = connectedHostIds();
    const rollback = patchSettingsOptimistic(path, value, targets.length > 0 ? targets : null);
    if (targets.length > 1) {
      void Promise.allSettled(targets.map((id) => api.setSettings(path, value, id))).then((outcomes) => {
        const failed = outcomes.filter((o): o is PromiseRejectedResult => o.status === "rejected");
        if (failed.length === outcomes.length) {
          rollback();
          toast.error("That setting was not saved", { description: String(failed[0]?.reason) });
        } else if (failed.length > 0) {
          toast.warning("Saved on some devices", {
            description: `${failed.length} ${failed.length === 1 ? "device" : "devices"} could not be reached right now and will catch up when reconnected.`,
          });
        }
      });
      return;
    }
    void api.setSettings(path, value, hostId).catch((error: unknown) => {
      rollback();
      toast.error("That setting was not saved", { description: String(error) });
    });
    return;
  }
  const rollback = patchSettingsOptimistic(path, value, hostId ? [hostId] : null);
  void api.setSettings(path, value, hostId).catch((error: unknown) => {
    rollback();
    toast.error("That setting was not saved", { description: String(error) });
  });
}

/**
 * The theme is drawn by this window as well as stored, so it changes before the host answers. Every other connected
 * device and client follows via fan-out and host peer sync.
 */
export function chooseTheme(theme: Theme): void {
  applyTheme(theme);
  writeSetting("client.theme", theme);
}
