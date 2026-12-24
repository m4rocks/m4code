/** The menu bar: macOS gets a standard app menu; Windows and Linux have none. */
import type { MenuItemConstructorOptions } from "electron";

export function menuTemplate(platform: NodeJS.Platform, name: string, dev: boolean): MenuItemConstructorOptions[] | null {
  if (platform !== "darwin") return null;
  return [
    {
      label: name,
      submenu: [
        { role: "about" },
        { type: "separator" },
        { role: "services" },
        { type: "separator" },
        { role: "hide" },
        { role: "hideOthers" },
        { role: "unhide" },
        { type: "separator" },
        { role: "quit" },
      ],
    },
    { label: "File", submenu: [{ role: "close" }] },
    { role: "editMenu" },
    // No zoom items: the app keeps the content size it was left at.
    { label: "View", submenu: [{ role: "togglefullscreen" }, ...(dev ? [{ role: "toggleDevTools" } as const] : [])] },
    { label: "Window", submenu: [{ role: "minimize" }, { role: "zoom" }, { type: "separator" }, { role: "close" }] },
  ];
}
