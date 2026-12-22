import type { ToolCall } from "@/protocol/ToolCall";

import { stripSuggestionsFences } from "../markdown/suggestions.logic";
import type { TimelineRow } from "./timeline.logic";

/**
 * Which of an agent's earlier messages in a turn stay out of the folded trace, besides its last one. Models often
 * report to the user and then keep working, and some forget that only the last message stays in view, so this
 * reads the turn itself instead of trusting them:
 * - A message with an image, a json-render block or a table: things for the user to read, not narration.
 * - The message just before a question to the user (an ask tool), which the question usually refers to.
 * - The message a steer interrupted, when it is a real reply rather than a progress note.
 * - A long answer followed by a short sign-off after little more work (settled turns only, so it does not flicker
 *   while the agent writes).
 * The last three follow t3code's `turnFoldReplies.ts`.
 */

const IMAGE_RE = /!\[[^\]]*\]\([^)]+\)|<img\s/i;
const JSON_RENDER_RE = /^\s*```json-render\b/m;
// A Markdown table: a pipe row directly above its |---| separator.
const TABLE_RE = /^\s*\|.*\|\s*\n\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/m;
const RICH_STRUCTURE_RE = /(?:^#{1,6}\s+\S|^```|^\|.+\|\s*$)/m;
const LIST_ITEM_RE = /^\s*(?:[-*+]|\d+\.)\s+\S/gm;

const QUESTION_TOOL_RE = /ask_user|askuserquestion|ask_question/i;
// Tools an agent calls to wait or tidy up after it has already answered.
const HOUSEKEEPING_TOOL_RE =
  /wait_subagent|list_subagents|update_steps|manage_task|link_session|taskstop|todowrite|archive_session|close_session/i;
const MAX_HOUSEKEEPING_TOOLS = 4;
// A long answer stays visible across one real tool call before the sign-off, e.g. a notes edit.
const MAX_WORK_AFTER_LONG_ANSWER = 1;
// Shorter messages between the answer and the sign-off are walked past as notes.
const MIN_ANSWER_LENGTH = 180;
// An answer that sat before a tool call must be at least this long to count.
const LONG_ANSWER_LENGTH = 400;
// The answer must be this many times the sign-off's length.
const ANSWER_TO_SIGNOFF_RATIO = 1.5;
// A reply a steer interrupted must be at least this long to stay.
const MIN_STEERED_REPLY_LENGTH = 120;
const THIN_REPLY_MAX_LENGTH = 260;
const INTERIM_NARRATION_MAX_LENGTH = 320;

const INTERIM_NARRATION_START_RE =
  /^(?:now )?(?:let me|i(?:['’]ll| will| am|['’]m) (?:now |going to )?(?:check|read|look|inspect|run|search|edit|update|fix|test|verify|start|open|create|write|build|investigate|fetch|pull|push|commit|wait|watch|review|compare|trace|find|grep|scan|query|continue|proceed|try|clean|kill|stop)|i(?:['’]m| am) (?:now |still |currently )?(?:checking|reading|looking|inspecting|running|searching|editing|updating|fixing|testing|verifying|starting|opening|creating|writing|building|investigating|fetching|pulling|pushing|committing|waiting|watching|reviewing|comparing|tracing|finding|grepping|scanning|querying|continuing|proceeding|trying|cleaning|killing|stopping))\b/i;
// "Let me" also opens answers and sign-offs, such as "Let me be clear: ..." or "Let me know ...".
const ANSWER_OPENER_RE =
  /^(?:now )?let me\s+(?:just |briefly )?(?:take a (?:moment|second) to )?(?:know|be (?:clear|honest|direct|upfront|explicit)|summari[sz]e|explain|clarify|recap|answer|restate|reiterate)\b/i;

/** Holds something for the user to look at: an image, inline UI or a table. */
export function isRichMessage(text: string): boolean {
  return IMAGE_RE.test(text) || JSON_RENDER_RE.test(text) || TABLE_RE.test(text);
}

/** A one-paragraph first-person progress note such as "Let me check" or "I'm running". English only. */
export function isShortInterimNarration(text: string): boolean {
  return (
    text.length < INTERIM_NARRATION_MAX_LENGTH &&
    !text.includes("\n\n") &&
    !RICH_STRUCTURE_RE.test(text) &&
    !text.match(LIST_ITEM_RE) &&
    INTERIM_NARRATION_START_RE.test(text) &&
    !ANSWER_OPENER_RE.test(text)
  );
}

/** A short sign-off with no headings, code, tables, or real list. */
function isThinReply(text: string): boolean {
  return (
    text.length <= THIN_REPLY_MAX_LENGTH &&
    !RICH_STRUCTURE_RE.test(text) &&
    (text.match(LIST_ITEM_RE)?.length ?? 0) < 2
  );
}

/** One turn's body flattened: agent messages (by body position), tools and thoughts, in order. */
type Step =
  | { kind: "agent"; at: number; text: string }
  | { kind: "tool"; call: ToolCall }
  | { kind: "thought" };

function flatten(body: ReadonlyArray<TimelineRow>): Step[] {
  const steps: Step[] = [];
  body.forEach((row, at) => {
    if (row.kind === "agent") {
      const cleaned = stripSuggestionsFences(row.text).trim();
      if (cleaned.length > 0) steps.push({ kind: "agent", at, text: cleaned });
    }
    if (row.kind === "work") {
      for (const item of row.items) steps.push(item.kind === "tool" ? { kind: "tool", call: item.call } : { kind: "thought" });
    }
  });
  return steps;
}

/** The agent message reached walking back from `from` past thoughts and whatever `skip` accepts. */
function messageBefore(steps: Step[], from: number, skip: (step: Step) => boolean): Extract<Step, { kind: "agent" }> | null {
  for (let at = from - 1; at >= 0; at -= 1) {
    const step = steps[at]!;
    if (step.kind === "thought" || skip(step)) continue;
    return step.kind === "agent" ? step : null;
  }
  return null;
}

const isTool = (step: Step, pattern: RegExp) => step.kind === "tool" && pattern.test(step.call.title);

/** The answer a short sign-off followed, if any. */
function answerBeforeSignoff(steps: Step[]): number | null {
  let lastAt = steps.length - 1;
  while (lastAt >= 0 && steps[lastAt]!.kind !== "agent") lastAt -= 1;
  const last = steps[lastAt];
  if (last?.kind !== "agent" || !isThinReply(last.text)) return null;
  let housekeeping = 0;
  let work = 0;
  const answer = messageBefore(steps, lastAt, (step) => {
    if (step.kind === "agent") return step.text.length < MIN_ANSWER_LENGTH;
    if (isTool(step, HOUSEKEEPING_TOOL_RE)) {
      housekeeping += 1;
      return housekeeping <= MAX_HOUSEKEEPING_TOOLS;
    }
    work += 1;
    return work <= MAX_WORK_AFTER_LONG_ANSWER;
  });
  if (answer === null) return null;
  if (work > 0 && answer.text.length < LONG_ANSWER_LENGTH) return null;
  if (answer.text.length < last.text.length * ANSWER_TO_SIGNOFF_RATIO || isShortInterimNarration(answer.text)) return null;
  return answer.at;
}

/**
 * Body positions of agent messages to keep in view besides the turn's answer.
 * `steered`: a steer the agent answered follows this turn. `settled`: the turn is no longer running.
 */
export function retainedReplies(
  body: ReadonlyArray<TimelineRow>,
  { steered, settled }: { steered: boolean; settled: boolean },
): Set<number> {
  const steps = flatten(body);
  const kept = new Set<number>();
  steps.forEach((step, at) => {
    if (step.kind === "agent" && isRichMessage(step.text)) kept.add(step.at);
    if (isTool(step, QUESTION_TOOL_RE)) {
      const before = messageBefore(steps, at, (skipped) => isTool(skipped, QUESTION_TOOL_RE));
      if (before !== null) kept.add(before.at);
    }
  });
  if (steered) {
    const before = messageBefore(steps, steps.length, () => false);
    if (before !== null && before.text.length >= MIN_STEERED_REPLY_LENGTH && !isShortInterimNarration(before.text)) {
      kept.add(before.at);
    }
  }
  if (settled) {
    const answer = answerBeforeSignoff(steps);
    if (answer !== null) kept.add(answer);
  }
  return kept;
}
