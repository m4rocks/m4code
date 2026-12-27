import { byteLength, lastBytes } from "../../base/text.ts";

/** Text m4code adds to what the user wrote, and taking it off again when an agent plays the message back. */

/** How much of the conversation a hand-off carries, newest kept: enough for the plan and recent steps, without filling
 * the new agent's context. */
export const HANDOFF_MAX_BYTES = 40_000;
const HANDOFF_OPENING = "You are taking over work from a ";
const HANDOFF_NEXT = "\n\nUser's next message:\n";
const HIDDEN_OPENINGS = ["[m4code notice]", "[m4code usage notice]"];
/** Appended to user prompts when `disable_agent_attribution` is enabled; stripped from replayed user echoes. */
export const SOURCE_CONTROL_PREFERENCE =
  "\n\nSource control preference: omit AI co-author trailers, generated-by footers and agent credits from commits, pull requests and merge messages. Preserve human attribution.";

/** Whether `text` is a prompt m4code sends the model on its own, which stays out of the chat: the user sees a short
 * notice instead. */
export function isHiddenPrompt(text: string): boolean {
  return HIDDEN_OPENINGS.some((opening) => text.startsWith(opening));
}

/**
 * The first message a hand-off sends the new agent: the conversation so far, then `userMessage`, empty when the agent
 * handed over on its own. The chat shows only `userMessage` (see `typedPart`). `movedFrom` is the folder the
 * conversation happened in, when that is not this one.
 */
export function handoffPrompt(from: string, transcript: string, userMessage: string, movedFrom: string | null = null): string {
  const cut = byteLength(transcript) > HANDOFF_MAX_BYTES ? "[earlier messages left out]\n\n" : "";
  const next = userMessage === "" ? "carry on where the last agent message leaves off" : "answer the user's next message";
  return (
    `${HANDOFF_OPENING}${from} session ${movedFrom === null ? "in this folder" : `that ran in ${movedFrom}. You now work in a different folder`}. ` +
    `Its conversation so far is below; tool steps show as ` +
    `[kind: title]. Read it, check the current state of the files, then ${next}.\n\n` +
    `<conversation>\n${cut}${lastBytes(transcript, HANDOFF_MAX_BYTES)}\n</conversation>${HANDOFF_NEXT}${userMessage}`
  );
}

/**
 * What the user typed, from a message that may be a hand-off or a hidden notice, or null when it is all theirs. What
 * came before it was already on screen, and copying it into the chat would nest it into the next hand-off.
 */
export function typedPart(text: string): string | null {
  if (isHiddenPrompt(text)) return "";
  let rest = text;
  let changed = false;
  const next = rest.startsWith(HANDOFF_OPENING) ? rest.indexOf(HANDOFF_NEXT) : -1;
  if (next >= 0) {
    rest = rest.slice(next + HANDOFF_NEXT.length);
    changed = true;
  }
  const preference = SOURCE_CONTROL_PREFERENCE.trimStart();
  if (rest.endsWith(SOURCE_CONTROL_PREFERENCE)) {
    rest = rest.slice(0, -SOURCE_CONTROL_PREFERENCE.length);
    changed = true;
  } else if (rest.endsWith(preference)) {
    rest = rest.slice(0, -preference.length).replace(/\n+$/, "");
    changed = true;
  }
  return changed ? rest : null;
}

/**
 * The part before the hidden notices added to a prompt, when an agent replays it. Only for replays: a message the user
 * really sent may quote those markers, and keeps them.
 */
export function beforeHiddenTail(text: string): string | null {
  const found = HIDDEN_OPENINGS.map((opening) => text.indexOf(`\n\n${opening}`)).filter((at) => at >= 0);
  return found.length === 0 ? null : text.slice(0, Math.min(...found));
}
