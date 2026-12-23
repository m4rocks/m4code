import type { ToolCall } from "@/protocol/ToolCall";

import { firstChars } from "../base/text.ts";
import { isHarnessStart } from "../harness/thread/entry.ts";
import { detailsOf } from "../harness/thread/tool.ts";
import { isNamedTool } from "../mcp/tool-names.ts";

/** Why the agent should ask for a second opinion: this many failures in a row, or the same steps over and over. */
export type NudgeReason = { readonly failures: number } | "loop";

/** `advised` when the agent just asked by itself, which makes a waiting nudge pointless. */
export type MonitorOutcome = { readonly nudge: NudgeReason } | "advised" | null;

const WINDOW = 8;
const REPEAT_WINDOW = 6;
/** Consecutive failed execute or check calls before the nudge. */
const FAILURE_THRESHOLD = 3;
const REPEAT_THRESHOLD = 3;
const COOLDOWN_CALLS = 6;
const MAX_NUDGES_PER_TURN = 2;
/** Calls remembered as seen, so a very long turn does not grow without end. */
const SEEN = 256;

interface Settled {
  readonly id: string;
  readonly kind: string;
  readonly signature: string;
  failed: boolean;
}

/**
 * Watches settled tool calls in a live turn for a streak of failures or a failing loop, so m4code can tell the model to
 * consult `ask_advisor`.
 */
export class AdvisorMonitor {
  readonly #seen = new Map<string, boolean>();
  #recent: Settled[] = [];
  #settled = 0;
  #streak = 0;
  #lastNudgeAt: number | null = null;
  #nudges = 0;

  resetTurn(): void {
    this.#seen.clear();
    this.#recent = [];
    this.#settled = 0;
    this.#streak = 0;
    this.#lastNudgeAt = null;
    this.#nudges = 0;
  }

  noteNudged(): void {
    this.#nudges++;
    this.#startOver();
  }

  #startOver(): void {
    this.#lastNudgeAt = this.#settled;
    this.#recent = [];
    this.#streak = 0;
  }

  observe(call: ToolCall): MonitorOutcome {
    if (isHarnessStart(call) || call.id === "" || (call.status !== "Done" && call.status !== "Failed")) return null;
    if (isM4codeTool(call, "ask_advisor")) {
      this.#seen.set(call.id, call.status === "Failed");
      this.#startOver();
      return "advised";
    }
    const isCheck = isM4codeTool(call, "run_check");
    const response = isCheck ? responseText(call) : null;
    // `run_check` adds the same advice to its own answer on a streak; take the cooldown here, so the agent is not told
    // twice.
    if (response?.includes("`ask_advisor`")) {
      if (!this.#seen.has(call.id)) {
        this.#settled++;
        this.noteNudged();
      }
      this.#seen.set(call.id, true);
      return null;
    }
    if (!this.#take(call, isCheck, callFailed(call, response))) return null;
    if (this.#nudges >= MAX_NUDGES_PER_TURN) return null;
    if (this.#lastNudgeAt !== null && this.#settled - this.#lastNudgeAt < COOLDOWN_CALLS) return null;
    if (this.#streak >= FAILURE_THRESHOLD) return { nudge: { failures: this.#streak } };
    return this.#loops() ? { nudge: "loop" } : null;
  }

  /** Count a settled call. Whether it says anything new. */
  #take(call: ToolCall, isCheck: boolean, failed: boolean): boolean {
    const counts = call.kind === "execute" || isCheck;
    const before = this.#seen.get(call.id);
    if (before !== undefined) {
      // An adapter can report `completed` before the terminal's exit code says otherwise. The call first settled as a
      // success; the late failure extends the streak from there.
      if (before || !failed) return false;
      this.#seen.set(call.id, true);
      const item = this.#recent.findLast((settled) => settled.id === call.id);
      if (item !== undefined) item.failed = true;
      if (counts) this.#streak++;
      return true;
    }
    if (this.#seen.size >= SEEN) this.#seen.clear();
    this.#seen.set(call.id, failed);
    this.#settled++;
    this.#recent = [...this.#recent, { id: call.id, kind: call.kind, signature: signatureOf(call), failed }].slice(-WINDOW);
    // Reads and other tools in between leave the streak alone, so retrying a failed command between reads still counts.
    if (counts && failed) this.#streak++;
    else if ((counts || call.kind === "edit") && !failed) this.#streak = 0;
    return true;
  }

  #loops(): boolean {
    // Repeating successful calls is normal edit-test work; only a loop that also holds a failure earns a nudge.
    const last = this.#recent.at(-1);
    if (last === undefined || this.#recent.length < REPEAT_THRESHOLD || !this.#recent.some((item) => item.failed)) return false;
    // Several edits to one file are normal too.
    const tail = this.#recent.slice(-REPEAT_WINDOW).map((item) => item.signature);
    if (last.kind !== "edit" && tail.filter((signature) => signature === last.signature).length >= REPEAT_THRESHOLD) return true;
    if (tail.length < REPEAT_WINDOW) return false;
    // A, B, A, B, A, B or A, B, C, A, B, C.
    const repeats = (every: number) => tail.every((signature, at) => signature === tail[at % every]);
    const distinct = (count: number) => new Set(tail.slice(0, count)).size > 1;
    return (distinct(2) && repeats(2)) || (distinct(3) && repeats(3));
  }
}

function isM4codeTool(call: ToolCall, name: string): boolean {
  return isNamedTool(call.title, name) || (detailsOf(call).server === "m4code" && call.title.trim() === name);
}

function responseText(call: ToolCall): string | null {
  const said = call.content.find((part) => "Text" in part);
  return detailsOf(call).response ?? (said !== undefined && "Text" in said ? said.Text : null);
}

/** The harness marked it failed, it exited non-zero, or a check's answer reports a failure. */
function callFailed(call: ToolCall, checkResponse: string | null): boolean {
  if (checkResponse?.includes("FAILED (exit ") || checkResponse?.includes("TIMED OUT (exit ")) return true;
  const code = detailsOf(call).exit_code;
  return (call.status === "Failed" || (code !== null && code !== 0)) && !isAnswer(call);
}

/** Exit code 1 from grep with no match, diff with differences or a false test is an answer, not a failure. */
function isAnswer(call: ToolCall): boolean {
  const { exit_code, command } = detailsOf(call);
  if (exit_code !== 1) return false;
  const program = (command ?? "").trim().split(/\s+/)[0]?.split("/").at(-1) ?? "";
  return ["grep", "egrep", "fgrep", "rg", "diff", "test", "["].includes(program);
}

const oneLine = (text: string | null) => (text ?? "").trim().split(/\s+/).join(" ");

/** What makes two calls the same step. */
function signatureOf(call: ToolCall): string {
  const { command, end_line, request } = detailsOf(call);
  const [path, line] = call.locations[0] ?? [null, null];
  const title = oneLine(call.title);
  if (call.kind === "execute") return `execute:${oneLine(command) || title}`;
  if (call.kind === "read") return path === null ? `read:${title}` : `read:${path}:${line}:${end_line}`;
  if (call.kind === "edit") return `edit:${path ?? title}`;
  const asked = oneLine(request);
  if (asked !== "") return `${call.kind}:${title}:${firstChars(asked, 160)}`;
  return path === null ? `${call.kind}:${title}` : `${call.kind}:${title}:${path}:${line}`;
}

/** What the agent is told, which the user never sees: it starts as a hidden notice. */
export function advisorNudgePrompt(reason: NudgeReason): string {
  if (reason === "loop") {
    return (
      "[m4code notice] A repeating loop of similar tool calls was detected. Pause instead of repeating the same steps and call " +
      "m4code's `ask_advisor` MCP tool with the specific decision or blocker and concise context so a strong read-only advisor can " +
      "help you break out of the loop. Always prefer m4code's MCP tools over repeating ad-hoc loops."
    );
  }
  return (
    `[m4code notice] ${reason.failures} consecutive tool or command calls failed. Pause before retrying the same approach and call ` +
    "m4code's `ask_advisor` MCP tool with the specific blocker, key evidence, and what you already tried so a strong read-only " +
    "advisor can give you a focused second opinion. Always prefer m4code's MCP tools (`ask_advisor`, `offload_fix`, `lsp_*`, " +
    "`run_check`) over repeating ad-hoc commands."
  );
}
