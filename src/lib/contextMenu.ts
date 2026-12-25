/**
 * Whether to stop the browser's own right-click menu for an event target.
 *
 * A browser tab keeps Chrome's menu off everywhere except text fields. The desktop window instead builds its own
 * menu from Electron's `context-menu` event (cut, copy and paste in a field, copy a selection, copy a link), and
 * preventing the DOM event stops Electron from emitting it at all, so the window leaves every target to Electron.
 */
export function blocksBrowserMenu(target: EventTarget | null, desktop: boolean): boolean {
  if (desktop) return false;
  return !(target instanceof Element && target.closest("input, textarea, [contenteditable='true']"));
}
