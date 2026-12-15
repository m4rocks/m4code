/**
 * The only platform seam in the app. Everything that differs between the desktop window and a browser tab
 * lives behind {@link Platform}; `getPlatform()` is the one place that decides which implementation to load,
 * so `@tauri-apps/api` never reaches app code (ESLint enforces it).
 */

export interface ConnectionInfo {
  /** The host's WebSocket URL, absolute. */
  url: string;
  /** The device token, or null to rely on the `m4code_token` cookie. */
  token: string | null;
}

export interface PlatformWindow {
  minimize(): Promise<void>;
  toggleMaximize(): Promise<void>;
  close(): Promise<void>;
  /** Starts a native window drag, for a custom top bar. */
  startDragging(): Promise<void>;
  isMaximized(): Promise<boolean>;
}

export type PlatformKind = "desktop" | "browser" | "mobile";
export type PlatformName = "macos" | "windows" | "linux" | "web";

/** A shortcut the native shell intercepted, as the key it was: enough to replay it as a `keydown`. */
export interface NativeShortcutKey {
  key: string;
  code: string;
  metaKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
}

export interface Platform {
  kind: PlatformKind;
  checkUpdate?: () => Promise<string | null>;
  installUpdate?(): Promise<void>;
  platformName: PlatformName;
  /** How to reach the host's WebSocket, and whether a token or the cookie authenticates it. */
  connection(): Promise<ConnectionInfo>;
  openExternal(url: string): Promise<void>;
  /** Shows a system notice; `threadId` is the session a tap on it opens. */
  notify(title: string, body: string, threadId: string | null): Promise<void>;
  /**
   * The platform's own folder picker, resolving to the folder or null when cancelled; null where there is none (a
   * browser), so the UI browses the host's folders instead.
   */
  pickFolder: (() => Promise<string | null>) | null;
  /** Window controls when the app draws its own top bar, null in a browser. */
  window: PlatformWindow | null;
  /**
   * The shortcut combos (`mod+shift+p` and the like) the native shell intercepts before the webview and
   * replays through `onNativeShortcut`: WKWebView consumes some chords as text key equivalents before the
   * page can see a `keydown`, so the unconditional ones are guaranteed delivery natively. Null in a browser,
   * where the page receives every keydown itself.
   */
  registerShortcuts: ((combos: string[]) => Promise<void>) | null;
  /** Hears a shortcut the native shell intercepted; returns the unsubscribe. Null in a browser. */
  onNativeShortcut: ((handler: (key: NativeShortcutKey) => void) => () => void) | null;
}

let cached: Promise<Platform> | null = null;

function isDesktop(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

/** Resolves the platform once per page. */
export function getPlatform(): Promise<Platform> {
  cached ??= isDesktop()
    ? import("./tauri").then((module) => module.platform)
    : import("./web").then((module) => module.platform);
  return cached;
}

/** Forgets the resolved platform, for tests. */
export function resetPlatform(): void {
  cached = null;
}
