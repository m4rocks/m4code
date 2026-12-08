import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";

import type { ConnectionInfo, Platform, PlatformName, PlatformWindow } from "@/platform";

interface HostConnection {
  url: string;
  token: string | null;
}

const appWindow = getCurrentWindow();

const nativeWindow: PlatformWindow = {
  minimize: () => appWindow.minimize(),
  toggleMaximize: () => appWindow.toggleMaximize(),
  close: () => appWindow.close(),
  startDragging: () => appWindow.startDragging(),
  isMaximized: () => appWindow.isMaximized(),
};

function platformName(): PlatformName {
  const agent = navigator.userAgent;
  if (/Mac|iPhone|iPad/.test(agent)) return "macos";
  if (/Win/.test(agent)) return "windows";
  return "linux";
}

/** The desktop window: Tauri commands and the native window handle. */
export const platform: Platform = {
  kind: "desktop",
  platformName: platformName(),
  connection: async (): Promise<ConnectionInfo> => {
    const info = await invoke<HostConnection>("host_connection");
    return { url: info.url, token: info.token };
  },
  openExternal: async (url: string) => {
    await invoke("open_external", { url });
  },
  notify: async (title: string, body: string) => {
    await invoke("notify", { title, body });
  },
  pickFolder: () => invoke<string | null>("pick_folder"),
  window: nativeWindow,
};
