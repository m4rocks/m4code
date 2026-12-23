/**
 * Whether a key pressed in `target` is being typed into something, so a shortcut must leave it alone. Monaco takes its
 * keys through a plain element in Chromium (an EditContext), which says it is not editable.
 */
export function takesTyping(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName) || target.closest(".monaco-editor") !== null;
}
