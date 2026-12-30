import type { Entry } from "@/protocol/Entry";
import type { ElicitationField } from "@/protocol/ElicitationField";
import type { PendingRequest } from "@/protocol/PendingRequest";
import type { ToolCall } from "@/protocol/ToolCall";

import { at, isObject, list, text } from "../base/json.ts";
import type { Adapter } from "../harness/adapter.ts";
import { toJsonValue } from "../harness/acp/elicitation.ts";
import { isHarnessStart } from "../harness/thread/entry.ts";

/** What a session decides from what it is given, with nothing to wait for and nothing to change. */

/**
 * How a message steered into a running turn is carried out:
 * - `active`: into the running turn, as negotiated with the agent.
 * - `interruptRestart`: cancel the turn and start the steered prompt, for attachments the agent can't take mid-turn.
 * - `followUp`: ahead of ordinary queued messages at the next prompt boundary.
 * - `refuse`: it waits in the queue like any other.
 */
export type SteerPlan = "active" | "interruptRestart" | "followUp" | "refuse";

/** Purely from what the adapter declares, never from which harness it is. */
export function decideSteer(adapter: Pick<Adapter, "steering" | "steeringAcceptsAttachments">, hasAttachments: boolean): SteerPlan {
  if (adapter.steering === "queueOnly") return "refuse";
  if (adapter.steering === "followUp") return "followUp";
  return hasAttachments && !adapter.steeringAcceptsAttachments ? "interruptRestart" : "active";
}

/** The text of a prompt, which some agents echo back while the turn runs. */
export function promptText(blocks: readonly unknown[]): string {
  return blocks.map((block) => (at(block, "type") === "text" ? (text(at(block, "text")) ?? "") : "")).join("");
}

/** Claude Code's own worktree tools, which move its process into another folder. */
export function isNativeWorktreeTool(title: string): boolean {
  const name = title.trim();
  return ["EnterWorktree", "ExitWorktree"].some((tool) => name === tool || name.startsWith(`${tool} `));
}

/** A tool call that is waiting to run or running. */
export function isUnsettled(call: ToolCall): boolean {
  return call.status === "Pending" || call.status === "Running";
}

/**
 * New words, thoughts or tool calls: what starts a turn the agent takes up unprompted. A notice that Claude's helper
 * writes into the transcript ("Task stopped by user", a model change) arrives as a message chunk set off as its own
 * blockquote, and is not work.
 */
export function isNewWork(update: unknown): boolean {
  const kind = at(update, "sessionUpdate");
  if (kind === "agent_message_chunk") return !(text(at(update, "content", "text")) ?? "").startsWith("\n\n> ");
  return kind === "agent_thought_chunk" || kind === "tool_call";
}

const CONVERSATION = new Set([
  "user_message_chunk",
  "agent_message_chunk",
  "agent_thought_chunk",
  "tool_call",
  "tool_call_update",
  "plan",
  "subagent_update",
  "session_message",
]);

/** Part of the conversation, rather than of the session around it. */
export function isConversationUpdate(update: unknown): boolean {
  return CONVERSATION.has(text(at(update, "sessionUpdate")) ?? "");
}

/**
 * `meta` with the fields of `extra` added, object into object, so an adapter's own fields and the instructions an agent
 * takes for its system prompt sit side by side.
 */
export function mergeMeta(meta: unknown, extra: unknown): unknown {
  if (!isObject(meta) || !isObject(extra)) return extra;
  const merged: Record<string, unknown> = { ...meta };
  for (const [key, value] of Object.entries(extra)) merged[key] = mergeMeta(merged[key] ?? null, value);
  return merged;
}

export type Answers = Readonly<Record<string, unknown>>;

/**
 * The user's answer to a question nobody waits on, as the message that carries it to the agent: the question quoted, as
 * a citation is, then the answer. Null when nothing was chosen.
 */
export function answerMessage(shown: PendingRequest, answers: Answers): string | null {
  if (shown.kind !== "question") return null;
  const chosen = shown.fields
    .map((field) => {
      // Never into the conversation, whoever asked.
      if (typeof field.kind === "object" && "Secret" in field.kind) return "";
      const parts: string[] = [];
      const answer = Object.hasOwn(answers, field.field) ? answers[field.field] : undefined;
      if (answer !== undefined) {
        if (Array.isArray(answer)) parts.push(...answer.filter((value): value is string => typeof value === "string"));
        else {
          const typed = typeof answer === "string" ? answer : JSON.stringify(answer);
          if (typed !== undefined) parts.push(typed);
        }
      }
      const note = field.note !== null && Object.hasOwn(answers, field.note.field) ? answers[field.note.field] : undefined;
      if (typeof note === "string" && note.trim() !== "") parts.push(note.trim());
      return parts.filter((part) => part !== "").join(", ");
    })
    .filter((answer) => answer !== "");
  if (chosen.length === 0) return null;
  const quoted = shown.title
    .trim()
    .split(/\r?\n/)
    .map((line) => (line.trim() === "" ? ">" : `> ${line}`));
  return `${quoted.join("\n")}\n\n${chosen.join("; ")}`;
}

/** The answers in the shape the agent's form wants them. */
export function formContent(fields: readonly ElicitationField[], answers: Answers): Record<string, unknown> {
  const content: Record<string, unknown> = {};
  for (const { field, kind, note, options } of fields) {
    const answer = Object.hasOwn(answers, field) ? answers[field] : undefined;
    const typedNote = note !== null && Object.hasOwn(answers, note.field) ? text(answers[note.field]) : null;
    if (kind === "MultiChoice" && note !== null && typedNote !== null) {
      const selected = [...list(answer)];
      if (note.value !== null && !selected.includes(note.value)) selected.push(note.value);
      content[field] = selected;
      content[note.field] = typedNote;
    } else if (kind === "Choice" && note !== null && typeof answer === "string" && !options.some((option) => option.value === answer)) {
      // An answer of the user's own to a choice goes to the field the agent gave for it, and the choice takes the option
      // that says so ("None of the above").
      content[note.field] = answer;
      if (note.value !== null) content[field] = note.value;
    } else if (answer !== undefined) {
      // A typed number arrives as the text the user typed.
      const typed = typeof kind === "object" && typeof answer === "string";
      content[field] = kind === "Boolean" ? answer === true || answer === "true" : typed ? toJsonValue(kind, [answer]) : answer;
    }
  }
  return content;
}

function withoutFolder(title: string, folder: string): string {
  const base = folder.replace(/[/\\]+$/, "").replaceAll("\\", "/");
  return base === "" ? title : title.replaceAll(`file://${base}/`, "").replaceAll(`${base}/`, "");
}

/** One line about what a running turn is doing right now, or null when none runs. */
export function currentStepOf(entries: readonly Entry[], folder: string, working: boolean): string | null {
  if (!working) return null;
  let lastTool: string | null = null;
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index];
    if (entry === undefined || "User" in entry) break;
    if (!("Tool" in entry) || isHarnessStart(entry.Tool)) continue;
    const label = withoutFolder(entry.Tool.title || entry.Tool.kind || "Tool", folder);
    if (isUnsettled(entry.Tool)) return label;
    lastTool ??= label;
  }
  const last = entries.at(-1);
  return last !== undefined && "Thought" in last ? "Thinking…" : (lastTool ?? "Working…");
}

/**
 * The answer to a permission request m4code answers by itself: an allowing option, or a refusing one. A refusal that
 * lets the agent carry on comes first: codex-acp's `decline`, then any `reject_once` that is not its turn-ending
 * `cancel`, which is the last resort. Never picks `reject_always`, which could persist a denial in the agent's
 * settings. Without a fitting option the request is answered as cancelled, which refuses it too.
 */
export function automaticOutcome(options: unknown, allow: boolean): object {
  const offered = list(options);
  const ofKind = (kind: string) => offered.find((option) => at(option, "kind") === kind);
  const declines = offered.find((option) => at(option, "optionId") === "decline" && at(option, "kind") === "reject_once");
  const refusals = offered.filter((option) => at(option, "kind") === "reject_once");
  const chosen = allow
    ? (ofKind("allow_once") ?? ofKind("allow_always"))
    : (declines ?? refusals.find((option) => at(option, "optionId") !== "cancel") ?? refusals[0]);
  const id = text(at(chosen, "optionId"));
  return id === null ? { outcome: "cancelled" } : { outcome: "selected", optionId: id };
}
