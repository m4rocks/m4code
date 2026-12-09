/**
 * What a parent session's conversation holds beyond the two voices: a subagent's report, a hidden system prompt, and
 * a hand-off's transcript.
 *
 * The host stores all three as user entries, because that is what the agent is sent. The old app read them back
 * (`parse_subagent_report`, `is_hidden_prompt`, `typed_part`): a report became a card with its own state, a hidden
 * prompt drew nothing, and a hand-off showed only the message the user actually typed. The text formats are fixed
 * strings in `src-tauri/src/harness/thread.rs`; these parsers mirror them exactly.
 */

const NOTICE_OPENINGS = ["[m4code notice]", "[m4code usage notice]"] as const;
const REPORT_OPENING = "[m4code subagent report]\n";
const REPORT_BODY = "\n\n";
const HANDOFF_OPENING = "You are taking over work from a ";
const HANDOFF_NEXT = "\n\nUser's next message:\n";

/** An internal prompt for the model that the chat draws as a compact notice, never as the user's words. */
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

export interface SubagentReport {
  /** The child session this report came from, which the "Open" chip selects. */
  id: string;
  harness: string;
  title: string;
  /** `completed`, `failed` or `interrupted`. */
  state: string;
  body: string;
}

/** A subagent's report, read back from the message the host sent its parent. */
export function parseSubagentReport(text: string): SubagentReport | null {
  if (!text.startsWith(REPORT_OPENING)) return null;
  const rest = text.slice(REPORT_OPENING.length);
  const split = rest.indexOf(REPORT_BODY);
  if (split === -1) return null;
  const header = rest.slice(0, split);
  const body = rest.slice(split + REPORT_BODY.length);
  const field = (key: string): string | null => {
    for (const line of header.split("\n")) {
      if (line.startsWith(`${key}: `)) return line.slice(key.length + 2);
    }
    return null;
  };
  const id = field("id");
  const harness = field("harness");
  const title = field("title");
  const state = field("state");
  if (id === null || harness === null || title === null || state === null) return null;
  return { id, harness, title, state, body };
}

/** What a report's badge says, and how loud it is. */
export function reportState(state: string): { label: string; tone: "subtle" | "ended" | "failed" } {
  if (state === "completed") return { label: "Completed", tone: "subtle" };
  if (state === "interrupted") return { label: "Interrupted", tone: "ended" };
  return { label: "Failed", tone: "failed" };
}

/** The one-line preview a closed report row shows: its title and how the child's turn ended. */
export function reportLine(report: SubagentReport): string {
  const ended =
    report.state === "completed" ? "done" : report.state === "interrupted" ? "interrupted" : "failed";
  return `${report.title} reported · ${ended}`;
}
