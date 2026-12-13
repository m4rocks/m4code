/**
 * What a session's conversation holds beyond the user's own words: a hidden system prompt and a hand-off's
 * transcript. The text formats are fixed strings in `src-tauri/src/harness/thread.rs`; these parsers mirror them.
 */

const NOTICE_OPENINGS = ["[m4code notice]", "[m4code usage notice]", "[m4code subagent report]"] as const;
const HANDOFF_OPENING = "You are taking over work from a ";
const HANDOFF_NEXT = "\n\nUser's next message:\n";

/** An internal prompt for the model that never renders as the user's words. */
export function isHiddenPrompt(text: string): boolean {
  return NOTICE_OPENINGS.some((opening) => text.startsWith(opening));
}

/**
 * The message a hand-off carries for the reader: everything after the transcript, and nothing when the agent handed
 * over on its own. Null when the text is not a hand-off at all, so a normal message is untouched.
 */
export function typedPart(text: string): string | null {
  if (isHiddenPrompt(text)) return "";
  if (!text.startsWith(HANDOFF_OPENING)) return null;
  const at = text.indexOf(HANDOFF_NEXT);
  return at === -1 ? "" : text.slice(at + HANDOFF_NEXT.length);
}
