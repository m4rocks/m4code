/** The one window: how it looks, what it may do, where it was, and coming back when its page crashes. */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { BrowserWindow, clipboard, Menu, type MenuItemConstructorOptions, nativeTheme, screen, shell } from "electron";

import { writeAtomic } from "../host/datadir.ts";
import { log } from "../host/logging.ts";
import { RecoveryBudget } from "./recovery.ts";
import { isExternal, originOf } from "./security.ts";
import { DEFAULT_STATE, MIN_SIZE, onScreen, readWindowState, type WindowState } from "./window-state.ts";

/** A pause before a crashed page is loaded again, doubled for each crash in the same minute. */
const RELOAD_DELAY_MS = 250;
const SAVE_DELAY_MS = 500;

export interface WindowNeeds {
  readonly title: string;
  readonly icon: string;
  readonly preload: string;
  /** `scheme://host` of the app's pages: nothing else is ever shown. */
  readonly origin: string;
  readonly stateFile: string;
  readonly devTools: boolean;
}

export const saveWindowState = (file: string, state: WindowState): void => {
  try {
    writeAtomic(file, JSON.stringify(state));
  } catch (error) {
    log("WARN", "could not save the window's place", { why: String(error) });
  }
};

function loadWindowState(file: string): WindowState {
  let saved: WindowState | null = null;
  try {
    saved = readWindowState(readFileSync(file, "utf8"));
  } catch {
    // The first start.
  }
  return onScreen(saved ?? DEFAULT_STATE, screen.getAllDisplays().map((display) => display.workArea));
}

export interface AppWindow {
  readonly window: BrowserWindow;
  /** Bring it up, the way it was last. */
  readonly show: () => void;
}

/** A hidden window: it loads the client all the same, as one closed to the tray does. */
export function createWindow(needs: WindowNeeds): AppWindow {
  const state = loadWindowState(needs.stateFile);
  const window = new BrowserWindow({
    title: needs.title,
    icon: needs.icon,
    width: state.width,
    height: state.height,
    ...state.position,
    minWidth: MIN_SIZE.width,
    minHeight: MIN_SIZE.height,
    show: false,
    backgroundColor: nativeTheme.shouldUseDarkColors ? "#121212" : "#ffffff",
    // The app draws its own window buttons, except on macOS, where the system's stay over the top bar.
    ...(process.platform === "darwin"
      ? { titleBarStyle: "hidden" as const, trafficLightPosition: { x: 16, y: 13 } }
      : { frame: false }),
    webPreferences: {
      preload: needs.preload,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      // Until the first paint, so a window that starts hidden is ready when it is first shown.
      backgroundThrottling: false,
    },
  });
  const contents = window.webContents;

  // Maximizing shows a window, so a hidden one is maximized when it is first shown.
  window.once("show", () => {
    if (state.maximized) window.maximize();
    if (state.fullscreen) window.setFullScreen(true);
  });
  window.once("ready-to-show", () => contents.setBackgroundThrottling(true));
  window.on("page-title-updated", (event) => event.preventDefault());

  let save: NodeJS.Timeout | null = null;
  let shown = false;
  window.on("show", () => {
    shown = true;
  });
  const saveNow = () => {
    if (save !== null) clearTimeout(save);
    save = null;
    // Before it was ever shown it is not yet the way it was left.
    if (!shown || window.isDestroyed() || window.isMinimized()) return;
    const { x, y, width, height } = window.getNormalBounds();
    saveWindowState(needs.stateFile, {
      position: { x, y },
      width,
      height,
      maximized: window.isMaximized(),
      fullscreen: window.isFullScreen(),
    });
  };
  const saveSoon = () => {
    if (save !== null) clearTimeout(save);
    save = setTimeout(saveNow, SAVE_DELAY_MS);
  };
  for (const event of ["resize", "move", "maximize", "unmaximize", "enter-full-screen", "leave-full-screen"] as const) {
    window.on(event as "resize", saveSoon);
  }
  window.on("close", saveNow);

  const stay = (event: { preventDefault: () => void }, url: string) => {
    if (originOf(url) !== needs.origin) event.preventDefault();
  };
  contents.on("will-navigate", (event) => stay(event, event.url));
  contents.on("will-redirect", (event) => stay(event, event.url));
  contents.on("will-attach-webview", (event) => event.preventDefault());
  contents.setWindowOpenHandler(({ url }) => {
    if (isExternal(url)) void shell.openExternal(url).catch(() => undefined);
    return { action: "deny" };
  });

  const crashes = new RecoveryBudget();
  contents.on("render-process-gone", (_event, details) => {
    if (details.reason === "clean-exit") return;
    const delay = crashes.next(Date.now(), RELOAD_DELAY_MS);
    if (delay === null) return log("ERROR", "the window's page crashed repeatedly; not loading it again", { reason: details.reason });
    log("WARN", "the window's page crashed; loading it again", { reason: details.reason });
    setTimeout(() => {
      if (!window.isDestroyed()) contents.reload();
    }, delay);
  });

  contents.on("context-menu", (_event, params) => {
    const items: MenuItemConstructorOptions[] = params.dictionarySuggestions.map((word) => ({
      label: word,
      click: () => contents.replaceMisspelling(word),
    }));
    if (items.length > 0) items.push({ type: "separator" });
    if (params.isEditable) items.push({ role: "cut" }, { role: "copy" }, { role: "paste" }, { role: "selectAll" });
    else if (params.selectionText.trim() !== "") items.push({ role: "copy" });
    if (isExternal(params.linkURL)) items.push({ label: "Copy link address", click: () => void clipboard.writeText(params.linkURL) });
    if (params.mediaType === "image") {
      items.push({ label: "Copy image", click: () => contents.copyImageAt(params.x, params.y) });
      if (isExternal(params.srcURL)) items.push({ label: "Copy image address", click: () => void clipboard.writeText(params.srcURL) });
    }
    if (items.length > 0) Menu.buildFromTemplate(items).popup({ window });
  });

  if (needs.devTools) {
    contents.on("before-input-event", (_event, input) => {
      if (input.type === "keyDown" && input.key === "F12") contents.toggleDevTools();
    });
  }

  const show = () => {
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
  };
  return { window, show };
}

/** The folder the client's build is in, beside the bundled main process. */
export const clientFolder = (): string => join(import.meta.dirname, "..", "dist");
