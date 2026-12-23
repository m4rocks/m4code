/**
 * Whether a key press belongs to an input method that is composing. WebKit ends the composition before the Enter that
 * confirmed it arrives, and only the old key code 229 still tells that one apart.
 */
export function isImeKey(event: KeyboardEvent): boolean {
  return event.isComposing || event.key === "Process" || event.keyCode === 229;
}
