/**
 * The only platform seam in the app. Everything that differs between the desktop window and a browser tab
 * lives behind {@link Platform}; `getPlatform()` is the one place that decides which implementation to load.
 */

export interface ConnectionInfo {
  /** The host's WebSocket URL, absolute. */
  url: string;
  /** The device token, or null to rely on the `m4code_token` cookie. */
  token: string | null;
}

export interface PlatformWindow {
  minimize: () => Promise<void>;
  toggleMaximize: () => Promise<void>;
  close: () => Promise<void>;
}

export type PlatformKind = "desktop" | "browser" | "mobile";
export type PlatformName = "macos" | "windows" | "web";

export interface Platform {
  kind: PlatformKind;
  platformName: PlatformName;
  /** How to reach the host's WebSocket, and whether a token or the cookie authenticates it. */
  connection(): Promise<ConnectionInfo>;
  openExternal(url: string): Promise<void>;
  /**
   * Opens the folder in this machine's file manager and raises its window; null where the platform cannot do both
   * (a browser tab), so the host's `platform.reveal` answers instead.
   */
  revealFolder: ((path: string) => Promise<void>) | null;
  /** Shows a system notice; `threadId` is the session a tap on it opens. */
  notify(title: string, body: string, threadId: string | null): Promise<void>;
  /**
   * The platform's own folder picker, resolving to the folder or null when cancelled; null where there is none (a
   * browser), so the UI browses the host's folders instead.
   */
  pickFolder: (() => Promise<string | null>) | null;
  /** Window controls when the app draws its own top bar, null in a browser. */
  window: PlatformWindow | null;
}

import { platform as webPlatform } from "./web";

let cached: Promise<Platform> | null = null;

/** Whether this is the desktop window (Electron injects `window.m4code`), not a browser tab. */
export function isDesktop(): boolean {
  return typeof window !== "undefined" && "m4code" in window;
}

/** Synchronous platform on web/iOS so the first frame renders Shell directly without a splash flash. */
export function getInitialPlatform(): Platform | null {
  if (typeof window === "undefined" || isDesktop()) return null;
  return webPlatform;
}

function loadPlatform(): Promise<{ platform: Platform }> {
  if (isDesktop()) return import("./electron");
  return Promise.resolve({ platform: webPlatform });
}

/** Resolves the platform once per page. */
export function getPlatform(): Promise<Platform> {
  cached ??= loadPlatform().then((module) => module.platform);
  return cached;
}
