import type { PlanItem } from "@/protocol/PlanItem";
import type { ToolCall } from "@/protocol/ToolCall";

import { firstChars } from "../base/text.ts";
import { isHarnessStart } from "../harness/thread/entry.ts";
import { detailsOf } from "../harness/thread/tool.ts";
import { isNamedTool } from "../mcp/tool-names.ts";

/** Why the agent should pause and reassess: failed runs, failed edits, or the same steps over and over. */
export type NudgeReason =
  | { readonly failures: number }
  | { readonly editFailures: number; readonly file: string | null }
  | "loop";

/** `delegated` when the agent already delegated for a second opinion, which makes a waiting nudge pointless. */
export type MonitorOutcome = { readonly nudge: NudgeReason } | "delegated" | null;

export interface MonitorOptions {
  /** Closer nudging for smaller models: tracks failed edits, edit verification, and permits one turn restart. */
  readonly close?: boolean;
}

const WINDOW = 8;
const REPEAT_WINDOW = 6;
/** Consecutive failed execute or check calls before the nudge. */
const FAILURE_THRESHOLD = 3;
/** Failed edits to the same file with no read in between before a Close-tier nudge. */
const SAME_FILE_EDIT_FAILURE_THRESHOLD = 2;
/** Consecutive failed edits across any files before a Close-tier nudge. */
const EDIT_FAILURE_THRESHOLD = 3;
const REPEAT_THRESHOLD = 3;
const COOLDOWN_CALLS = 6;
const MAX_NUDGES_PER_TURN = 2;
const MAX_RESTARTS_PER_TASK = 1;
/** Settled tool calls with an open checklist untouched before reminding the agent. */
const PLAN_STALE_CALLS = 12;
const MAX_PLAN_NUDGES_PER_TASK = 3;
/** Calls remembered as seen, so a very long turn does not grow without end. */
const SEEN = 256;

interface Settled {
  readonly id: string;
  readonly kind: string;
  readonly signature: string;
  failed: boolean;
}

/**
 * Watches settled tool calls in a live turn for a streak of failures or a failing loop, so m4code can nudge the model to
 * pause and reassess or get a read-only second opinion with `delegate`.
 */
export class LoopMonitor {
  readonly #seen = new Map<string, boolean>();
  #recent: Settled[] = [];
  #settled = 0;
  #streak = 0;
  #editStreak = 0;
  #editFileFailures = new Map<string, number>();
  #lastNudgeAt: number | null = null;
  #nudges = 0;
  #restarts = 0;
  #needsVerify = false;
  #verifyNudged = false;
  #callsSincePlan = 0;
  #planNudges = 0;

  /** Start of a new user request: clears both turn counters and per-task restart/verification caps. */
  resetTask(): void {
    this.#restarts = 0;
    this.#needsVerify = false;
    this.#verifyNudged = false;
    this.#planNudges = 0;
    this.resetTurn();
  }

  resetTurn(): void {
    this.#seen.clear();
    this.#recent = [];
    this.#settled = 0;
    this.#streak = 0;
    this.#editStreak = 0;
    this.#editFileFailures.clear();
    this.#lastNudgeAt = null;
    this.#nudges = 0;
    this.#callsSincePlan = 0;
  }

  notePlanUpdated(): void {
    this.#callsSincePlan = 0;
  }

  /** Returns a hidden reminder when an active checklist has gone stale, or null. */
  stalePlanPrompt(plan: readonly PlanItem[]): string | null {
    if (this.#callsSincePlan < PLAN_STALE_CALLS || this.#planNudges >= MAX_PLAN_NUDGES_PER_TASK) return null;
    if (!plan.some((item) => item.status === "in_progress" || item.status === "pending")) return null;
    return stalePlanReminder(plan);
  }

  notePlanNudged(): void {
    this.#planNudges++;
    this.#callsSincePlan = 0;
  }

  noteNudged(): void {
    this.#nudges++;
    this.#startOver();
  }

  canRestart(): boolean {
    return this.#restarts < MAX_RESTARTS_PER_TASK;
  }

  noteRestarted(): void {
    this.#restarts++;
    this.noteNudged();
  }

  needsVerification(): boolean {
    return this.#needsVerify && !this.#verifyNudged;
  }

  noteVerifyNudged(): void {
    this.#verifyNudged = true;
  }

  #startOver(): void {
    this.#lastNudgeAt = this.#settled;
    this.#recent = [];
    this.#streak = 0;
    this.#editStreak = 0;
    this.#editFileFailures.clear();
  }

  observe(call: ToolCall, options?: MonitorOptions): MonitorOutcome {
    if (isHarnessStart(call) || call.id === "" || (call.status !== "Done" && call.status !== "Failed")) return null;
    if (isM4codeTool(call, "delegate")) {
      this.#seen.set(call.id, call.status === "Failed");
      this.#startOver();
      return "delegated";
    }
    const isCheck = isM4codeTool(call, "run_check");
    const response = isCheck ? responseText(call) : null;
    const failed = callFailed(call, response);
    if (!this.#take(call, isCheck, failed)) return null;
    if (this.#nudges >= MAX_NUDGES_PER_TURN) return null;
    if (this.#lastNudgeAt !== null && this.#settled - this.#lastNudgeAt < COOLDOWN_CALLS) return null;
    if (this.#streak >= FAILURE_THRESHOLD) return { nudge: { failures: this.#streak } };
    if (options?.close && call.kind === "edit" && failed) {
      const file = fileOf(call);
      const sameFile = file !== null ? (this.#editFileFailures.get(file) ?? 0) : 0;
      if (sameFile >= SAME_FILE_EDIT_FAILURE_THRESHOLD) return { nudge: { editFailures: sameFile, file } };
      if (this.#editStreak >= EDIT_FAILURE_THRESHOLD) return { nudge: { editFailures: this.#editStreak, file } };
    }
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
      if (call.kind === "edit") this.#noteEditFailure(call);
      return true;
    }
    if (this.#seen.size >= SEEN) this.#seen.clear();
    this.#seen.set(call.id, failed);
    this.#settled++;
    if (!isM4codeTool(call, "update_progress")) this.#callsSincePlan++;
    this.#recent = [...this.#recent, { id: call.id, kind: call.kind, signature: signatureOf(call), failed }].slice(-WINDOW);
    // Reads and other tools in between leave the streak alone, so retrying a failed command between reads still counts.
    if (counts && failed) this.#streak++;
    else if ((counts || call.kind === "edit") && !failed) this.#streak = 0;
    this.#trackEditsAndVerification(call, isCheck, failed);
    return true;
  }

  #noteEditFailure(call: ToolCall): void {
    this.#editStreak++;
    const file = fileOf(call);
    if (file !== null) this.#editFileFailures.set(file, (this.#editFileFailures.get(file) ?? 0) + 1);
  }

  #trackEditsAndVerification(call: ToolCall, isCheck: boolean, failed: boolean): void {
    if (call.kind === "edit") {
      if (failed) {
        this.#noteEditFailure(call);
      } else {
        this.#editStreak = 0;
        const file = fileOf(call);
        if (file !== null) this.#editFileFailures.delete(file);
        if (!isDocOnlyEdit(call)) this.#needsVerify = true;
      }
      return;
    }
    if (call.kind === "read" && !failed) {
      const file = fileOf(call);
      if (file !== null) this.#editFileFailures.delete(file);
      return;
    }
    if (!failed && (isCheck || isVerificationCommand(call))) {
      this.#needsVerify = false;
    }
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

const DOC_EXTENSIONS = /\.(md|mdx|txt|rst|adoc)$/i;
const DOC_BASENAMES = /^(license|copying|changelog|authors|contributors|notice)(\.[^.]+)?$/i;
const VERIFY_COMMAND =
  /\b(test|check|lint|build|typecheck|tsc|vitest|jest|pytest|phpunit|rspec|mocha|playwright|oxlint|eslint|biome|clippy|mypy|pyright|flake8|ruff|astro\s+check|cargo\s+(test|check|build|clippy)|go\s+(test|vet|build)|dotnet\s+(test|build)|gradle\s+(test|check|build)|mvn\s+(test|verify|compile))\b/i;

function fileOf(call: ToolCall): string | null {
  const path = call.locations[0]?.[0];
  return typeof path === "string" && path.trim() !== "" ? path.trim() : null;
}

function isDocOnlyEdit(call: ToolCall): boolean {
  const path = fileOf(call);
  if (path === null) return false;
  const base = path.split(/[/\\]/).at(-1) ?? path;
  return DOC_EXTENSIONS.test(base) || DOC_BASENAMES.test(base);
}

/** Whether a shell command that exited 0 counts as verifying code changes (for harnesses that skip `run_check`). */
function isVerificationCommand(call: ToolCall): boolean {
  if (call.kind !== "execute") return false;
  const { command, exit_code } = detailsOf(call);
  if (exit_code !== null && exit_code !== 0) return false;
  return VERIFY_COMMAND.test(command ?? call.title);
}

/** What the agent is told, which the user never sees: it starts as a hidden notice. */
export function loopNudgePrompt(reason: NudgeReason, restarted = false): string {
  if (reason === "loop") {
    const tail = restarted
      ? " Inspect any partial edits before continuing, reassess, or get a read-only second opinion with `delegate`."
      : " Stop repeating this. Reassess, or get a read-only second opinion with `delegate`.";
    return `[m4code notice] A repeating loop of similar tool calls was detected.${tail}`;
  }
  if ("editFailures" in reason) {
    const where = reason.file ? ` on ${reason.file}` : "";
    return `[m4code notice] ${reason.editFailures} failed edits${where}. Re-read the exact lines, inspect any partial edits, then make one smaller exact edit.`;
  }
  const tail = restarted
    ? " Inspect any partial edits before continuing, reassess, or get a read-only second opinion with `delegate`."
    : " Stop repeating this. Reassess, or get a read-only second opinion with `delegate`.";
  return `[m4code notice] ${reason.failures} consecutive tool or command calls failed.${tail}`;
}

/** Turn-end hidden follow-up for Close-tier models that edited code without a passing check afterwards. */
export const VERIFY_NUDGE_PROMPT =
  "[m4code notice] You edited code without running a passing test, typecheck, or build afterwards. Verify your changes before finishing.";

/** Hidden mid-turn reminder when an active checklist has not been updated recently. */
export function stalePlanReminder(plan: readonly PlanItem[]): string {
  const open = plan.filter((item) => item.status === "in_progress" || item.status === "pending");
  const preview = plan.length <= 12 ? plan : (open.length > 0 ? open : plan).slice(0, 12);
  const listed = preview.map((item) => `- [${item.status}] ${item.text}`).join("\n");
  const partial =
    preview.length < plan.length
      ? `\n- … (showing ${preview.length} of ${plan.length} items — keep all remaining items if sending a full replacement)`
      : "";
  return `[m4code notice] Your progress checklist has not been updated recently:\n${listed}${partial}\nUpdate your progress checklist if you have finished or moved to another step.`;
}
