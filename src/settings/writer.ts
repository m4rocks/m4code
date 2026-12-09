import { toast } from "sonner";

import type { JsonValue } from "@/protocol/serde_json/JsonValue";
import { api, connectedHostIds } from "@/runtime/api";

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

/**
 * Writes one setting and reports a refusal.
 * - Shared settings fan out to every connected host (and each host propagates via LWW timestamps to offline/indirect
 *   peers in the mesh).
 * - Machine-local settings write only to `hostId` (defaulting to the primary host).
 */
export function writeSetting(path: string, value: JsonValue, hostId?: string | null): void {
  if (isSharedSetting(path)) {
    const targets = connectedHostIds();
    if (targets.length > 1) {
      void Promise.allSettled(targets.map((id) => api.setSettings(path, value, id))).then((outcomes) => {
        const failed = outcomes.filter((o): o is PromiseRejectedResult => o.status === "rejected");
        if (failed.length === outcomes.length) {
          toast.error("That setting was not saved", { description: String(failed[0]?.reason) });
        } else if (failed.length > 0) {
          toast.warning("Saved on some devices", {
            description: `${failed.length} ${failed.length === 1 ? "device" : "devices"} could not be reached right now and will catch up when reconnected.`,
          });
        }
      });
      return;
    }
  }
  void api.setSettings(path, value, hostId).catch((error: unknown) => {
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
