/** The tray icon the window closes to, its menu, and how many sessions run. */
import { join } from "node:path";

import { app, Menu, type MenuItemConstructorOptions, nativeImage, Tray } from "electron";

export const trayTooltip = (name: string, working: number): string =>
  working === 0 ? name : working === 1 ? `${name}: 1 session running` : `${name}: ${working} sessions running`;

/**
 * The white lettering of the dark tile as a mask, which macOS tints to match the bar. `pixels` are four bytes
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

/** Shows or removes the icon and keeps its tooltip true. Electron cannot hide a tray icon, so it is made and destroyed.
 * The generated image is made once and reused: recreating the tray (every show after a hide) must not rerun the
 * pixel loop that letters it. */
export function createTray(needs: TrayNeeds): (visible: boolean, working: number) => void {
  let tray: Tray | null = null;
  let lastTooltip: string | null = null;
  let image: ReturnType<typeof trayImage> | null = null;
  const items: MenuItemConstructorOptions[] = [
    { label: `Show ${needs.name}`, click: needs.show },
    { label: "Quit", click: () => app.quit() },
  ];
  return (visible, working) => {
    if (!visible) {
      tray?.destroy();
      tray = null;
      lastTooltip = null;
      return;
    }
    if (tray === null) {
      image ??= trayImage(needs.icons);
      const made = new Tray(image);
      const menu = Menu.buildFromTemplate(items);
      made.setContextMenu(menu);
      // Windows gives Electron's tray only a right-click menu, so a click opens the same menu.
      if (process.platform === "win32") made.on("click", () => made.popUpContextMenu());
      tray = made;
      lastTooltip = null;
    }
    const nextTooltip = trayTooltip(needs.name, working);
    if (nextTooltip !== lastTooltip) {
      lastTooltip = nextTooltip;
      tray.setToolTip(nextTooltip);
    }
  };
}
