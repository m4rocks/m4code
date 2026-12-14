import { WebLinksAddon } from "@xterm/addon-web-links";
import type { Terminal } from "@xterm/xterm";

import { getPlatform } from "@/platform";
import { isMac } from "@/shell/commands/keybindings";

/**
 * Opens a link a terminal prints, on Ctrl+click (Command+click on macOS) as in VS Code and Windows Terminal: a plain
 * click belongs to selecting text. Through the platform, because a desktop window cannot open a browser tab itself.
 */
function openLink(event: MouseEvent, uri: string): void {
  if (!(isMac() ? event.metaKey : event.ctrlKey)) return;
  void getPlatform()
    .then((platform) => platform.openExternal(uri))
    .catch(() => undefined);
}

/** Makes a terminal's URLs clickable: the ones it prints as text, and the OSC 8 hyperlinks programs mark up. */
export function linkTerminal(term: Terminal): void {
  term.loadAddon(new WebLinksAddon(openLink));
  term.options.linkHandler = { activate: openLink };
}
