import type { Effort } from "@/protocol/Effort";
import type { Harness } from "@/protocol/Harness";
import type { HarnessInfo } from "@/protocol/HarnessInfo";
import type { Permission } from "@/protocol/Permission";
import type { JsonValue } from "@/protocol/serde_json/JsonValue";

/**
 * Reading the host's settings object. The host owns it as the legacy `Settings` struct (`src-tauri/src/store/
 * settings.rs`) plus the client's own keys under `client`, and writes are dot paths into the same object, so the
 * dialog reads through these helpers instead of assuming a shape.
 */

export type Theme = "system" | "dark" | "light";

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

export function settingCount(
  settings: JsonValue | null,
  path: string,
  fallback: number,
  range?: { min: number; max: number },
): number {
  const value = readSetting(settings, path);
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  if (range === undefined) return value;
  return Math.min(Math.max(Math.round(value), range.min), range.max);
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

export function permissionLabel(permission: Permission): string {
  switch (permission) {
    case "read-only":
      return "Read-only";
    case "auto":
      return "Auto";
    case "full-access":
      return "Full Access";
  }
}

export function effortLabel(effort: Effort): string {
  switch (effort) {
    case "low":
      return "Low";
    case "medium":
      return "Medium";
    case "high":
      return "High";
    case "xhigh":
      return "Extra High";
    case "max":
      return "Max";
  }
}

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

/** The four harnesses the host can run, for before `host.hello` fills in the real list. */
export const HARNESSES: readonly Harness[] = ["claude", "codex", "opencode", "antigravity"];

export function harnessLabel(harness: Harness, info?: HarnessInfo): string {
  if (info !== undefined) return info.name;
  switch (harness) {
    case "claude":
      return "Claude Code";
    case "codex":
      return "Codex";
    case "opencode":
      return "OpenCode";
    case "antigravity":
      return "Antigravity";
  }
}

/** `default` is the harness's own pick, which is what an unset setting means. */
export const MODEL_DEFAULT = "default";

export function encodeModel(harness: Harness, id: string): string {
  return `${harness}:${id}`;
}

export function decodeModel(value: string): { harness: Harness; id: string } | null {
  const at = value.indexOf(":");
  if (at <= 0 || at === value.length - 1) return null;
  const harness = value.slice(0, at);
  if (!(HARNESSES as readonly string[]).includes(harness)) return null;
  return { harness: harness as Harness, id: value.slice(at + 1) };
}

/** The picker value for a stored `{ harness, id }` model, or `default` when none is stored. */
export function storedModel(settings: JsonValue | null, path: string): string {
  const stored = readSetting(settings, path);
  if (stored === null || typeof stored !== "object" || Array.isArray(stored)) return MODEL_DEFAULT;
  const harness = stored.harness;
  const id = stored.id;
  if (typeof harness !== "string" || typeof id !== "string") return MODEL_DEFAULT;
  return encodeModel(harness as Harness, id);
}

