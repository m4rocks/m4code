/** The tray icon the window closes to, its menu, and how many sessions run. */
import { join } from "node:path";

import { app, Menu, type MenuItemConstructorOptions, nativeImage, Tray } from "electron";

/** Stock GNOME hides tray icons, so closing the window there must ask instead of silently hiding. */
export const trayVisible = (platform: NodeJS.Platform = process.platform, desktop = process.env["XDG_CURRENT_DESKTOP"]): boolean =>
  platform !== "linux" || desktop !== "GNOME";

export const trayTooltip = (name: string, working: number): string =>
  working === 0 ? name : working === 1 ? `${name}: 1 session running` : `${name}: ${working} sessions running`;

/**
 * The white lettering of the dark tile as a mask, which macOS and Linux tint to match the bar. `pixels` are four bytes
 * each with alpha last and a grey lettering colour, so which of the first three is which does not matter.
 */
export function lettering(pixels: Uint8Array): Buffer {
  const mask = Buffer.from(pixels);
  for (let at = 0; at + 3 < mask.length; at += 4) {
    const ink = Math.max(0, mask[at]! - 18);
    mask[at + 3] = Math.min(255, Math.floor((ink * mask[at + 3]!) / 237));
    mask[at] = mask[at + 1] = mask[at + 2] = 0;
  }
  return mask;
}

function trayImage(icons: string) {
  if (process.platform === "win32") return nativeImage.createFromPath(join(icons, "icon.ico"));
  const tile = nativeImage.createFromPath(join(icons, "128x128.png")).resize({ width: 36, height: 36, quality: "best" });
  const image = nativeImage.createFromBitmap(lettering(tile.toBitmap()), { width: 36, height: 36, scaleFactor: 2 });
  image.setTemplateImage(true);
  return image;
}

export interface TrayNeeds {
  readonly name: string;
  readonly icons: string;
  readonly show: () => void;
}

/** Shows or removes the icon and keeps its tooltip true. Electron cannot hide a tray icon, so it is made and destroyed. */
export function createTray(needs: TrayNeeds): (visible: boolean, working: number) => void {
  let tray: Tray | null = null;
  const items: MenuItemConstructorOptions[] = [
    { label: "Show m4code", click: needs.show },
    { label: "Quit", click: () => app.quit() },
  ];
  return (visible, working) => {
    if (!visible || !trayVisible()) {
      tray?.destroy();
      tray = null;
      return;
    }
    if (tray === null) {
      const made = new Tray(trayImage(needs.icons));
      const menu = Menu.buildFromTemplate(items);
      made.setContextMenu(menu);
      // Tauri's tray opens its menu on either button; Windows gives Electron's only the right one.
      if (process.platform === "win32") made.on("click", () => made.popUpContextMenu());
      tray = made;
    }
    tray.setToolTip(trayTooltip(needs.name, working));
  };
}
