import { WebLinksAddon } from "@xterm/addon-web-links";
import type { Terminal } from "@xterm/xterm";

import { TOUCH_QUERY } from "@/hooks/useMediaQuery";
import { getPlatform, type Platform } from "@/platform";
import { isMac } from "@/shell/commands/keybindings";

function opensOnPlainClick(): boolean {
  return typeof matchMedia === "function" && matchMedia(TOUCH_QUERY).matches;
}

/**
 * Makes a terminal's URLs clickable: the ones it prints as text, and the OSC 8 hyperlinks programs mark up.
 *
 * On desktop a link opens on Ctrl+click (Command+click on macOS) so a plain click stays free for selecting text.
 * On mobile/touch devices there is no Ctrl key, so a plain tap opens the link directly.
 * Through the platform, because a desktop window cannot open a browser tab itself.
 */
export function linkTerminal(term: Terminal): void {
  // Resolve up front so a mobile tap calls `openExternal` synchronously inside the gesture (avoiding popup blockers).
  let resolved: Platform | null = null;
  const platformReady = getPlatform();
  void platformReady.then((platform) => {
    resolved = platform;
  }).catch(() => undefined);

  const openLink = (event: MouseEvent, uri: string): void => {
    if (!opensOnPlainClick() && !(isMac() ? event.metaKey : event.ctrlKey)) return;
    if (resolved !== null) {
      void resolved.openExternal(uri).catch(() => undefined);
      return;
    }
    void platformReady
      .then((platform) => platform.openExternal(uri))
      .catch(() => undefined);
  };

  term.loadAddon(new WebLinksAddon(openLink));
  term.options.linkHandler = { activate: openLink };
}
