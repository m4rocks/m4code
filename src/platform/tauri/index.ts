import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";

import type { ConnectionInfo, NativeShortcutKey, Platform, PlatformName, PlatformWindow } from "@/platform";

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
  checkUpdate: () => invoke<string | null>("check_update"),
  installUpdate: () => invoke<void>("install_update"),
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
  registerShortcuts: async (combos: string[]): Promise<void> => {
    await invoke("register_shortcuts", { combos });
  },
  onNativeShortcut: (handler: (key: NativeShortcutKey) => void): (() => void) => {
    let disposed = false;
    let off: (() => void) | undefined;
    void listen<NativeShortcutKey>("m4code-shortcut", (event) => handler(event.payload))
      .then((unlisten) => {
        off = unlisten;
        if (disposed) unlisten();
      })
      .catch(() => undefined);
    return () => {
      disposed = true;
      off?.();
    };
  },
};
