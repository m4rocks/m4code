/**
 * Which of an agent's messages were only said on the way, and go into the work beside them. Anything with substance
 * stays where it was written. Structure and place decide, not what the words mean.
 */

const IMAGE_RE = /!\[[^\]]*\]|<img\s/i;
// Headings, fenced blocks (code and inline UI among them), quotes, table rows and list items, and the line of dashes or
// equals signs under a heading or a table's first row, which needs no pipes at its ends.
const RICH_STRUCTURE_RE = /^\s*(?:#{1,6}\s+\S|```|~~~|>|\|.+\|\s*$|(?:[-*+]|\d+[.)])\s+\S|[|:\s]*--[-|:\s]*$|==+\s*$)/m;
/** A message under this long is a note whatever it says. */
const SHORT_LENGTH = 200;
/** One that opens as narration ("Let me check") is a note up to this long. */
const NARRATION_LENGTH = 320;
/** A longer update, in plain paragraphs, is one on the way up to this long. */
const UPDATE_LENGTH = 600;

const NARRATION_START_RE =
  /^(?:now )?(?:let me|i(?:['’]ll| will| am|['’]m) (?:now |going to )?(?:check|read|look|inspect|run|search|edit|update|fix|test|verify|start|open|create|write|build|investigate|fetch|pull|push|commit|wait|watch|review|compare|trace|find|grep|scan|query|continue|proceed|try|clean|kill|stop)|i(?:['’]m| am) (?:now |still |currently )?(?:checking|reading|looking|inspecting|running|searching|editing|updating|fixing|testing|verifying|starting|opening|creating|writing|building|investigating|fetching|pulling|pushing|committing|waiting|watching|reviewing|comparing|tracing|finding|grepping|scanning|querying|continuing|proceeding|trying|cleaning|killing|stopping))\b/i;
// "Let me" also opens answers and sign-offs, such as "Let me be clear: ..." or "Let me know ...".
const ANSWER_OPENER_RE =
  /^(?:now )?let me\s+(?:just |briefly )?(?:take a (?:moment|second) to )?(?:know|be (?:clear|honest|direct|upfront|explicit)|summari[sz]e|explain|clarify|recap|answer|restate|reiterate)\b/i;

const isPlain = (text: string) => !IMAGE_RE.test(text) && !RICH_STRUCTURE_RE.test(text);

/** A short note, known for one whatever comes after it. */
export function isProgressNote(text: string): boolean {
  if (text.length >= NARRATION_LENGTH || text.includes("\n\n") || !isPlain(text)) return false;
  return text.length < SHORT_LENGTH || (NARRATION_START_RE.test(text) && !ANSWER_OPENER_RE.test(text));
}

/**
 * A longer update the agent worked on from, given the message its stretch closed with. One that says more than the
 * closing message may be the answer itself, ahead of a "Done.", so it stays.
 */
export function isPassingUpdate(text: string, closing: string): boolean {
  return text.length < UPDATE_LENGTH && text.length <= Math.max(SHORT_LENGTH, closing.length) && isPlain(text);
}
