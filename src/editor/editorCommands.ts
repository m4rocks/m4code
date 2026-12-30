import { registerCommands } from "@/shell/commands/registry";

import { showEditor, useEditor } from "./editorStore";

/**
 * The editor pane's commands. They register on import rather than on mount: the pane is only in the tree while the
 * editor is open, and Mod+P has to be able to open it from the conversation.
 */

/** Whether the keyboard is somewhere in the editor pane. */
export function paneHasFocus(): boolean {
  const pane = document.querySelector("[data-editor-pane]");
  return pane !== null && pane.contains(document.activeElement);
}

/** Keeps focus inside the editor pane when a tab unmounts, so a second Mod+W closes the next tab instead of the session. */
export function focusEditorPane(): void {
  const pane = document.querySelector<HTMLElement>("[data-editor-pane]");
  pane?.focus({ preventScroll: true });
}

/** Mod+W closes the front tab, but only takes the key while the editor has it; unsaved text asks first. */
export function closeFocusedTab(): void {
  if (!paneHasFocus()) return;
  const { tabs, active, requestClose } = useEditor.getState();
  if (tabs.length === 0) return;
  requestClose(Math.min(active, tabs.length - 1));
  if (useEditor.getState().tabs.length < tabs.length) focusEditorPane();
}

/** Mod+P: the file finder, opening the editor beside the conversation if it is closed. */
export function openFileFinder(): void {
  showEditor();
  useEditor.getState().setQuickOpen(true);
}

registerCommands([
  { id: "editor.quickOpen", title: "Open a file", group: "Editor", shortcut: "mod+p", run: openFileFinder },
  { id: "editor.closeTab", title: "Close editor tab", group: "Editor", shortcut: "mod+w", when: paneHasFocus, run: closeFocusedTab },
]);
