/**
 * Which of an agent's messages are progress notes: short words said on the way, which go into the work beside them once
 * the run is over. Anything with substance stays where it was written.
 */

const IMAGE_RE = /!\[[^\]]*\]\([^)]+\)|<img\s/i;
// Headings, fenced blocks (code and inline UI among them), table rows and list items.
const RICH_STRUCTURE_RE = /^\s*(?:#{1,6}\s+\S|```|\|.+\|\s*$|(?:[-*+]|\d+\.)\s+\S)/m;
/** A message under this long is a note whatever it says. */
const SHORT_LENGTH = 200;
/** One that opens as narration ("Let me check") is a note up to this long. */
const NARRATION_LENGTH = 320;

const NARRATION_START_RE =
  /^(?:now )?(?:let me|i(?:['’]ll| will| am|['’]m) (?:now |going to )?(?:check|read|look|inspect|run|search|edit|update|fix|test|verify|start|open|create|write|build|investigate|fetch|pull|push|commit|wait|watch|review|compare|trace|find|grep|scan|query|continue|proceed|try|clean|kill|stop)|i(?:['’]m| am) (?:now |still |currently )?(?:checking|reading|looking|inspecting|running|searching|editing|updating|fixing|testing|verifying|starting|opening|creating|writing|building|investigating|fetching|pulling|pushing|committing|waiting|watching|reviewing|comparing|tracing|finding|grepping|scanning|querying|continuing|proceeding|trying|cleaning|killing|stopping))\b/i;
// "Let me" also opens answers and sign-offs, such as "Let me be clear: ..." or "Let me know ...".
const ANSWER_OPENER_RE =
  /^(?:now )?let me\s+(?:just |briefly )?(?:take a (?:moment|second) to )?(?:know|be (?:clear|honest|direct|upfront|explicit)|summari[sz]e|explain|clarify|recap|answer|restate|reiterate)\b/i;

export function isProgressNote(text: string): boolean {
  if (text.includes("\n\n") || IMAGE_RE.test(text) || RICH_STRUCTURE_RE.test(text)) return false;
  return text.length < SHORT_LENGTH || (text.length < NARRATION_LENGTH && NARRATION_START_RE.test(text) && !ANSWER_OPENER_RE.test(text));
}
