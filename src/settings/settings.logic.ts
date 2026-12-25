import { isHarness } from "@/lib/harness";
import type { Platform } from "@/platform";
import type { Effort } from "@/protocol/Effort";
import type { Harness } from "@/protocol/Harness";
import type { Permission } from "@/protocol/Permission";
import type { JsonValue } from "@/protocol/serde_json/JsonValue";
import { deviceNameFromUserAgent } from "@/runtime/hosts";

/**
 * Reading the host's settings object. The host owns it as the `Settings` interface (`host/store/settings.ts`)
 * plus the client's own keys under `client`, and writes are dot paths into the same object, so the
 * dialog reads through these helpers instead of assuming a shape.
 */

export type Theme = "system" | "dark" | "light";

export const COMPACT_K = { min: 1, max: 10_000, default: 400 };

export function compactThresholdK(settings: JsonValue | null): number {
  const value = readSetting(settings, "auto_compact_k");
  if (typeof value !== "number" || !Number.isFinite(value)) return COMPACT_K.default;
  return Math.min(Math.max(Math.round(value), COMPACT_K.min), COMPACT_K.max);
}

export function readSetting(settings: JsonValue | null, path: string): JsonValue {
  let current: JsonValue = settings;
  for (const part of path.split(".")) {
    if (current === null || typeof current !== "object" || Array.isArray(current)) return null;
    current = current[part] ?? null;
  }
  return current;
}

export function settingText(settings: JsonValue | null, path: string): string {
  const value = readSetting(settings, path);
  return typeof value === "string" ? value : "";
}

export function settingFlag(settings: JsonValue | null, path: string, fallback: boolean): boolean {
  const value = readSetting(settings, path);
  return typeof value === "boolean" ? value : fallback;
}

/** One of a fixed set of strings, falling back when the host's value is missing or unknown. */
export function settingChoice<T extends string>(
  settings: JsonValue | null,
  path: string,
  options: readonly T[],
  fallback: T,
): T {
  const value = readSetting(settings, path);
  return typeof value === "string" && (options as readonly string[]).includes(value)
    ? (value as T)
    : fallback;
}

export type FollowUp = "queue" | "steer";

/** What a message sent mid-turn does; steering is what a fresh install does (`store::FollowUp`). */
export function followUpSetting(settings: JsonValue | null): FollowUp {
  return settingChoice(settings, "follow_up", ["queue", "steer"] as const, "steer");
}

export const THEMES: readonly Theme[] = ["system", "dark", "light"];

/** The client's theme; `system` follows the OS, which is what a fresh install shows. */
export function themeSetting(settings: JsonValue | null): Theme {
  return settingChoice(settings, "client.theme", THEMES, "system");
}

export const FAVORITE_MODELS_PATH = "client.favoriteModels";

/** Pinned models shown at the top of the model picker, stored as `"${harness}:${id}"` keys. */
export function favoriteModelsSetting(settings: JsonValue | null): string[] {
  const value = readSetting(settings, FAVORITE_MODELS_PATH);
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const keys: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || item.length === 0 || seen.has(item)) continue;
    seen.add(item);
    keys.push(item);
  }
  return keys;
}

/** Which model group's limits the usage displays show for `harness`; null when all groups are shown. */
export function usageGroupSetting(settings: JsonValue | null, harness: Harness): string | null {
  const value = readSetting(settings, `usage_groups.${harness}`);
  return typeof value === "string" && value !== "" ? value : null;
}

export function toggledFavoriteModel(current: readonly string[], key: string): string[] {
  return current.includes(key) ? current.filter((item) => item !== key) : [...current, key];
}

/** The top bar's colour in each scheme (`--background`), which the browser paints the status bar with. */
const THEME_COLORS = { dark: "#121212", light: "#ffffff" } as const;

export function applyTheme(theme: Theme): void {
  document.documentElement.dataset.theme = theme;
  // index.html carries one tag per scheme, and a browser uses the first that matches, so a chosen theme rewrites both
  // rather than adding a third that would never win.
  for (const meta of document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')) {
    const scheme = meta.getAttribute("media")?.includes("light") ? "light" : "dark";
    meta.content = THEME_COLORS[theme === "system" ? scheme : theme];
  }
}

export const PERMISSIONS: readonly Permission[] = ["read-only", "auto", "full-access"];

const PERMISSION_LABELS: Record<Permission, string> = { "read-only": "Read-only", auto: "Auto", "full-access": "Full Access" };
export const permissionLabel = (permission: Permission): string => PERMISSION_LABELS[permission];

const EFFORT_LABELS: Record<Effort, string> = { low: "Low", medium: "Medium", high: "High", xhigh: "Extra High", max: "Max" };
export const effortLabel = (effort: Effort): string => EFFORT_LABELS[effort];

/** `123456` as the two groups a person reads aloud. */
export function formatPairCode(code: string): string {
  const digits = code.trim();
  if (digits.length <= 3) return digits;
  return `${digits.slice(0, 3)} ${digits.slice(3)}`;
}

/** How long a pairing code is good for, counted from the pair answer. */
export function remainingLabel(expiresAt: number, now: number): string {
  const left = expiresAt - now;
  if (left <= 0) return "expired";
  const seconds = Math.ceil(left / 1000);
  const minutes = Math.floor(seconds / 60);
  return `expires in ${minutes}:${String(seconds % 60).padStart(2, "0")}`;
}

/** A `pairedAt`/`lastSeenAt` moment, in the compact form a list row has room for. */
export function momentLabel(ms: number): string {
  return new Date(ms).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** `default` is the harness's own pick, which is what an unset setting means. */
export const MODEL_DEFAULT = "default";

/** Whether shared settings can reach a connected desktop; with no hosts known yet, leave controls usable. */
export function sharedSettingsAvailable(envs: readonly { status: string }[]): boolean {
  return envs.length === 0 || envs.some((env) => env.status === "open");
}

/** How Settings → About names the window or browser the person is looking at. */
export function clientRunningAs(platform: Pick<Platform, "kind" | "platformName">, userAgent: string): string {
  if (platform.kind === "desktop") return `${platform.platformName === "macos" ? "macOS" : "Windows"} desktop`;
  return deviceNameFromUserAgent(userAgent);
}

export function encodeModel(harness: Harness, id: string): string {
  return `${harness}:${id}`;
}

/** The `{ harness, id }` model stored at `path`, or null when there is none. */
export function modelSetting(settings: JsonValue | null, path: string): { harness: Harness; id: string } | null {
  const harness = settingText(settings, `${path}.harness`);
  const id = settingText(settings, `${path}.id`);
  return isHarness(harness) && id !== "" ? { harness, id } : null;
}
