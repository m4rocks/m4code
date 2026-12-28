/**
 * What the desktop window's preload script puts on `window.m4code`, and the main process answers. Each call is one IPC
 * channel of the same name.
 */
import type { ConnectionInfo } from "@/platform";

export const BRIDGE_NAME = "m4code";

/** The one thing the main process says unasked: a notice was clicked, and which session it is about. */
export const OPEN_THREAD = "m4code:openThread";

export interface DesktopBridge {
  connection: () => Promise<ConnectionInfo>;
  openExternal: (url: string) => Promise<void>;
  revealFolder: (path: string) => Promise<void>;
  notify: (title: string, body: string) => Promise<void>;
  pickFolder: () => Promise<string | null>;
  minimize: () => Promise<void>;
  toggleMaximize: () => Promise<void>;
  close: () => Promise<void>;
}

export const BRIDGE_CALLS: readonly (keyof DesktopBridge)[] = [
  "connection",
  "openExternal",
  "revealFolder",
  "notify",
  "pickFolder",
  "minimize",
  "toggleMaximize",
  "close",
];

/** A call's answer, so that a refusal keeps its words: Electron prefixes the message of an error thrown to a page. */
export type BridgeAnswer = { readonly value: unknown } | { readonly error: string };
