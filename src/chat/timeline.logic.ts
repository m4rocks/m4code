import type { Checkpoint } from "@/protocol/Checkpoint";
import type { Entry } from "@/protocol/Entry";
import type { NoticeEvent } from "@/protocol/NoticeEvent";
import type { ToolCall } from "@/protocol/ToolCall";

import { isHiddenPrompt, parseSubagentReport, typedPart, type SubagentReport } from "./report.logic";

/**
 * Turns a conversation into timeline rows. Consecutive tool calls and thoughts fold into one work group, so a
 * long turn reads as a compact log instead of thirty lines; everything else keeps its own row. Checkpoints land
 * between turns, before the entry the turn started at.
 */

export type ToolAction = "read" | "edit" | "execute" | "search" | "fetch" | "think" | "other";

/** ACP's tool kinds, plus the near-synonyms some agents use for edits. */
export function toolAction(kind: string): ToolAction {
  switch (kind.toLowerCase()) {
    case "read":
      return "read";
    case "edit":
    case "write":
    case "delete":
    case "move":
      return "edit";
    case "execute":
      return "execute";
    case "search":
      return "search";
    case "fetch":
      return "fetch";
    case "think":
      return "think";
    default:
      return "other";
  }
}

const ACTION_ORDER: ToolAction[] = ["edit", "execute", "read", "search", "fetch", "think", "other"];

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

function actionLabel(action: ToolAction, count: number): string {
  switch (action) {
    case "read":
      return `Read ${plural(count, "file", "files")}`;
    case "edit":
      return `Changed ${plural(count, "file", "files")}`;
    case "execute":
      return `Ran ${plural(count, "command", "commands")}`;
    case "search":
      return `Searched code ${plural(count, "time", "times")}`;
    case "fetch":
      return `Fetched ${plural(count, "page", "pages")}`;
    case "think":
      return count === 1 ? "Thought" : `Thought (×${count})`;
    case "other":
      return `Used ${plural(count, "tool", "tools")}`;
  }
}

export interface WorkSummary {
  summary: string;
  failed: boolean;
}

/** `Changed 2 files and ran 1 command`: the two loudest actions, in the order a reader cares about them. */
export function summarizeTools(calls: ToolCall[]): WorkSummary {
  if (calls.length === 0) return { summary: "", failed: false };
  const counts = new Map<ToolAction, number>();
  for (const call of calls) {
    const action = toolAction(call.kind);
    counts.set(action, (counts.get(action) ?? 0) + 1);
  }
  const clauses = [...counts]
    .sort(([a], [b]) => ACTION_ORDER.indexOf(a) - ACTION_ORDER.indexOf(b))
    .slice(0, 2)
    .map(([action, count]) => actionLabel(action, count));
  const summary =
    clauses.length === 1
      ? clauses[0]
      : `${clauses[0]} and ${clauses[1].charAt(0).toLowerCase()}${clauses[1].slice(1)}`;
  return { summary, failed: calls.some((call) => call.status === "Failed") };
}

/** A tool call has not settled yet. */
export function toolCallIsLive(call: ToolCall): boolean {
  return call.status === "Pending" || call.status === "Running";
}

export type WorkItem =
  | { kind: "tool"; index: number; call: ToolCall }
  | { kind: "thought"; index: number; text: string };

export type TimelineRow =
  | { kind: "user"; key: string; index: number; text: string; ordinal: number }
  | { kind: "agent"; key: string; index: number; text: string }
  | {
      kind: "notice";
      key: string;
      index: number;
      text: string;
      error: boolean;
      event: NoticeEvent | null;
    }
  | { kind: "boundary"; key: string; index: number; text: string }
  | { kind: "report"; key: string; index: number; report: SubagentReport }
  | {
      kind: "work";
      key: string;
      index: number;
      items: WorkItem[];
      summary: string;
      failed: boolean;
      live: boolean;
    };

function workRow(start: number, items: WorkItem[]): TimelineRow {
  const calls = items.flatMap((item) => (item.kind === "tool" ? [item.call] : []));
  const summary =
    calls.length === 0
      ? items.length === 1
        ? "Thought"
        : `Thought (×${items.length})`
      : summarizeTools(calls).summary;
  return {
    kind: "work",
    key: `work-${start}`,
    index: start,
    items,
    summary,
    failed: calls.some((call) => call.status === "Failed"),
    live: calls.some(toolCallIsLive),
  };
}

export function buildTimeline(entries: Entry[]): TimelineRow[] {
  const rows: TimelineRow[] = [];

  let pending: WorkItem[] = [];
  let start = 0;
  const flush = () => {
    if (pending.length > 0) rows.push(workRow(start, pending));
    pending = [];
  };

  entries.forEach((entry, index) => {
    if ("Tool" in entry) {
      if (pending.length === 0) start = index;
      pending.push({ kind: "tool", index, call: entry.Tool });
      return;
    }
    if ("Thought" in entry) {
      if (pending.length === 0) start = index;
      pending.push({ kind: "thought", index, text: entry.Thought });
      return;
    }

    flush();
    if ("User" in entry) {
      // The three user entries that are not the user's words: a subagent's report, a hidden system prompt, and a
      // hand-off whose transcript is already on screen.
      const report = parseSubagentReport(entry.User);
      if (report !== null) {
        rows.push({ kind: "report", key: `report-${index}`, index, report });
      } else if (!isHiddenPrompt(entry.User)) {
        const typed = typedPart(entry.User);
        rows.push({
          kind: "user",
          key: `user-${index}`,
          index,
          text: typed ?? entry.User,
          ordinal: userOrdinal(entries, index),
        });
      }
    } else if ("Agent" in entry) {
      rows.push({ kind: "agent", key: `agent-${index}`, index, text: entry.Agent });
    } else if ("Notice" in entry) {
      rows.push({
        kind: "notice",
        key: `notice-${index}`,
        index,
        text: entry.Notice.text,
        error: entry.Notice.error,
        event: entry.Notice.event ?? null,
      });
    } else {
      rows.push({ kind: "boundary", key: `boundary-${index}`, index, text: entry.WorkspaceBoundary });
    }
  });

  flush();
  return rows;
}

/** 0-based position of this entry among the user's messages; the ordinal a rewind addresses. */
export function userOrdinal(entries: Entry[], index: number): number {
  let ordinal = 0;
  for (let at = 0; at < index && at < entries.length; at += 1) {
    if ("User" in entries[at]) ordinal += 1;
  }
  return ordinal;
}

/** A user entry the reader can see: not a hidden system prompt, and not a subagent's report. */
export function isVisibleUserEntry(entry: Entry): boolean {
  return "User" in entry && !isHiddenPrompt(entry.User) && parseSubagentReport(entry.User) === null;
}

/** The old app's outline preview length, in characters. */
const OUTLINE_PREVIEW_CHARS = 72;

export interface TurnOutlineItem {
  /** 1-based number among the reader's own prompts. */
  turn: number;
  /** Index of this `User` entry in the conversation, which the chat scrolls to. */
  index: number;
  /** The prompt's first non-empty line, one line and at most `OUTLINE_PREVIEW_CHARS` characters. */
  preview: string;
}

/**
 * The inspector's outline: one row per prompt the reader typed, in order, as `thread/outline.rs` collected it.
 * Hidden system prompts and a subagent's report are not turns.
 */
export function collectTurnOutline(entries: Entry[]): TurnOutlineItem[] {
  const items: TurnOutlineItem[] = [];
  entries.forEach((entry, index) => {
    if (!isVisibleUserEntry(entry) || !("User" in entry)) return;
    items.push({ turn: items.length + 1, index, preview: turnPreview(typedPart(entry.User) ?? entry.User) });
  });
  return items;
}

/** A prompt as one line: its first non-empty line, whitespace runs collapsed, and `…` past the limit. */
export function turnPreview(text: string, maxChars: number = OUTLINE_PREVIEW_CHARS): string {
  const firstLine = text
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line !== "");
  const collapsed = (firstLine ?? "").split(/\s+/).filter(Boolean).join(" ");
  if (collapsed === "") return "(empty message)";
  if (maxChars <= 0) return "";
  const chars = Array.from(collapsed);
  if (chars.length <= maxChars) return collapsed;
  return `${chars.slice(0, maxChars).join("").trimEnd()}…`;
}

/** The last user message at or before `index`, or null when the conversation has none. */
export function lastUserIndex(entries: Entry[], index: number): number | null {
  for (let at = Math.min(index, entries.length - 1); at >= 0; at -= 1) {
    if (isVisibleUserEntry(entries[at])) return at;
  }
  return null;
}

export function userPromptText(entries: Entry[], index: number): string | null {
  const at = lastUserIndex(entries, index);
  if (at === null) return null;
  const entry = entries[at];
  return "User" in entry ? entry.User : null;
}

/** The checkpoint recorded for the turn that starts at `entryIndex`, else the closest earlier one. */
export function checkpointForEntry(
  checkpoints: Checkpoint[],
  entryIndex: number,
): Checkpoint | null {
  const exact = checkpoints.find((checkpoint) => checkpoint.entryIndex === entryIndex);
  if (exact) return exact;
  const earlier = checkpoints
    .filter((checkpoint) => checkpoint.entryIndex <= entryIndex)
    .sort((a, b) => b.entryIndex - a.entryIndex);
  return earlier[0] ?? null;
}

/** The files a tool call names, deduplicated, so a row does not list the same path twice. */
export function toolLocations(call: ToolCall): { path: string; line: number | null }[] {
  const seen = new Set<string>();
  const out: { path: string; line: number | null }[] = [];
  for (const [path, line] of call.locations) {
    const key = `${path}:${line ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ path, line });
  }
  return out;
}

/** Terminal output of a call, whichever of the three fields the harness filled in. */
export function toolOutput(call: ToolCall): string | null {
  const details = call.details;
  if (!details) return null;
  const parts = [details.stdout, details.stderr].filter(
    (text): text is string => typeof text === "string" && text.length > 0,
  );
  if (parts.length > 0) return parts.join("\n");
  return details.output && details.output.length > 0 ? details.output : null;
}

/** A thought's first line, cleaned of markdown, for the one-line preview a collapsed row shows. */
export function thoughtPreview(text: string, max = 120): string {
  const first = text
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!first) return "";
  const cleaned = first
    .replace(/^#{1,6}\s+/, "")
    .replace(/^[-*+]\s+/, "")
    .replace(/\*\*|__|`/g, "")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1");
  return cleaned.length > max ? `${cleaned.slice(0, max).trimEnd()}…` : cleaned;
}

/** Which kind of run a stretch of steps is: pure exploration folds into "Explored: …", anything else into work. */
export function runIsExploration(items: WorkItem[]): boolean {
  const calls = items.flatMap((item) => (item.kind === "tool" ? [item.call] : []));
  if (calls.length === 0 || calls.length !== items.length) return false;
  return calls.every((call) => ["read", "search", "fetch"].includes(call.kind));
}

/** `Explored: 2 file reads, 1 search` — what a run of reads, searches and fetches looked at. */
export function explorationLabel(items: WorkItem[]): string {
  const counts = { read: 0, search: 0, fetch: 0 };
  for (const item of items) {
    if (item.kind !== "tool") continue;
    if (item.call.kind === "read") counts.read += 1;
    else if (item.call.kind === "search") counts.search += 1;
    else if (item.call.kind === "fetch") counts.fetch += 1;
  }
  const plural = (count: number, one: string, many: string) =>
    `${count} ${count === 1 ? one : many}`;
  const parts: string[] = [];
  if (counts.read > 0) parts.push(plural(counts.read, "file read", "file reads"));
  if (counts.search > 0) parts.push(plural(counts.search, "search", "searches"));
  if (counts.fetch > 0) parts.push(plural(counts.fetch, "fetch", "fetches"));
  return `Explored: ${parts.join(", ")}`;
}

/** `3 tool calls`, `Thought, 1 tool call`, `Thought` — what a run of steps holds. */
export function runLabel(items: WorkItem[]): string {
  const thoughts = items.filter((item) => item.kind === "thought").length;
  const calls = items.length - thoughts;
  const callsLabel =
    calls === 0 ? null : calls === 1 ? "1 tool call" : `${calls} tool calls`;
  if (callsLabel === null) return "Thought";
  return thoughts > 0 ? `Thought, ${callsLabel}` : callsLabel;
}

/** The line a run shows: exploration counts what it looked at, work counts its steps. */
export function runSummary(items: WorkItem[]): string {
  return runIsExploration(items) ? explorationLabel(items) : runLabel(items);
}

/** The last step's own one-liner, shown beside a closed run so it says what it is doing right now. */
export function runPreview(items: WorkItem[], cwd: string | null = null): string {
  const last = items[items.length - 1];
  if (!last) return "";
  if (last.kind === "thought") return thoughtPreview(last.text);
  return titleInCwd(last.call, cwd);
}

/** A call's title, with the session's own folder cut off the paths in it. */
export function titleInCwd(call: ToolCall, cwd: string | null): string {
  const title = call.title.length > 0 ? call.title : call.kind.length > 0 ? call.kind : "Tool";
  if (cwd === null || cwd.length === 0) return title;
  const base = cwd.replace(/\/+$/, "").replace(/\\/g, "/");
  if (base.length === 0) return title;
  return title
    .replaceAll(`file://${base}/`, "")
    .replaceAll(`${base}/`, "");
}

/** A path relative to the session's folder, for the chips beside a tool title. */
export function relativeToCwd(path: string, cwd: string | null): string {
  const cleaned = path.replace(/^file:\/\//, "").replace(/\\/g, "/");
  if (cwd === null || cwd.length === 0) return cleaned;
  const base = cwd.replace(/\/+$/, "").replace(/\\/g, "/");
  if (base.length === 0) return cleaned;
  if (cleaned === base) return cleaned;
  return cleaned.startsWith(`${base}/`) ? cleaned.slice(base.length + 1) : cleaned;
}

/** `src/a.ts:L42-L48`, `src/a.ts:L42`, `src/a.ts` — the label of a location chip. */
export function locationLabel(
  path: string,
  line: number | null,
  endLine: number | null,
  cwd: string | null,
): string {
  const relative = relativeToCwd(path, cwd);
  if (line === null) return relative;
  if (endLine !== null && endLine > line) return `${relative}:L${line}-L${endLine}`;
  return `${relative}:L${line}`;
}

/** The text fields of a call's details, labelled as the old app labelled them. */
export function labeledOutput(call: ToolCall): [string, string][] {
  const details = call.details;
  if (!details) return [];
  const out: [string, string][] = [];
  if (details.stdout) out.push(["stdout", details.stdout]);
  if (details.stderr) out.push(["stderr", details.stderr]);
  if (details.output) out.push(["Output", details.output]);
  if (details.request) out.push(["Request", details.request]);
  if (details.response) out.push(["Response", details.response]);
  return out;
}

/** Whether a call has anything to open: a diff alone is drawn where it belongs, not in the trace. */
export function hasToolDetails(call: ToolCall): boolean {
  return (
    call.content.some((item) => !("Diff" in item)) ||
    Boolean(call.details?.command) ||
    labeledOutput(call).length > 0
  );
}

/** The text parts worth showing: only when the call carries no structured output of its own. */
export function toolTextContent(call: ToolCall): string[] {
  if (labeledOutput(call).length > 0 || call.details?.command) return [];
  return call.content.flatMap((item) => ("Text" in item && item.Text.length > 0 ? [item.Text] : []));
}
