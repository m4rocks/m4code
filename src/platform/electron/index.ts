import type { Platform, PlatformName } from "@/platform";

import { BRIDGE_NAME, type DesktopBridge } from "./bridge";
import "./window.css";

const bridge = (window as unknown as Record<typeof BRIDGE_NAME, DesktopBridge>)[BRIDGE_NAME];

function platformName(): PlatformName {
  const agent = navigator.userAgent;
  if (/Mac|iPhone|iPad/.test(agent)) return "macos";
  if (/Win/.test(agent)) return "windows";
  return "linux";
}

/** The desktop window under Electron: everything native goes through the preload's bridge. */
export const platform: Platform = {
  kind: "desktop",
  platformName: platformName(),
  checkUpdate: () => bridge.checkUpdate(),
  installUpdate: () => bridge.installUpdate(),
  connection: () => bridge.connection(),
  openExternal: (url) => bridge.openExternal(url),
  notify: (title, body) => bridge.notify(title, body),
  pickFolder: () => bridge.pickFolder(),
  window: {
    minimize: () => bridge.minimize(),
    toggleMaximize: () => bridge.toggleMaximize(),
    close: () => bridge.close(),
  },
  // Chromium hands every chord to the page first, so nothing has to be taken before it.
  registerShortcuts: null,
  onNativeShortcut: null,
};
