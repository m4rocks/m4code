import type { Checkpoint } from "@/protocol/Checkpoint";
import type { Entry } from "@/protocol/Entry";
import type { EntryOrigin } from "@/protocol/EntryOrigin";
import type { NoticeEvent } from "@/protocol/NoticeEvent";
import type { ToolCall } from "@/protocol/ToolCall";

import { classifyNotice, isSubagentReportNotice } from "./notice.logic";
import { isHiddenPrompt, typedPart } from "./report.logic";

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

/** The host's synthetic tool call for a harness adapter starting, drawn like any other tool call. */
export const HARNESS_START_ID_PREFIX = "m4code:start:";

export function isHarnessStartCall(call: ToolCall): boolean {
  return call.id.startsWith(HARNESS_START_ID_PREFIX);
}

const M4CODE_UNAMBIGUOUS_PREFIXES = [
  "mcp__m4code__",
  "Run mcp_m4code_",
  "Run mcp_m4code.",
  "mcp_m4code.",
  "mcp_m4code_",
  "mcp.m4code.",
  "m4code: ",
] as const;

const M4CODE_AMBIGUOUS_PREFIXES = ["m4code__", "m4code_", "m4code.", "m4code/"] as const;

// Fallback for saved sessions without `details.server`; keep in sync with `is_known_tool` in `src-tauri/src/mcp/mod.rs`.
const KNOWN_M4CODE_TOOLS = new Set([
  "workspace_context",
  "link_session",
  "unlink_session",
  "suggest_effort",
  "list_models",
  "set_model",
  "ask_user",
  "ask_user_async",
  "architecture_map",
  "architecture_lookup",
  "lsp_diagnostics",
  "lsp_definition",
  "lsp_references",
  "lsp_symbols",
  "lsp_hover",
  "run_check",
  "ask_advisor",
  "scout_context",
  "verify_diff",
  "offload_fix",
  "list_devices",
  "list_code_sessions",
  "read_code_session",
  "search_sessions",
  "search_projects",
  "start_code_session",
  "send_session_message",
  "set_session_device",
  "close_session",
  // Kept for transcripts recorded before the tool was renamed.
  "archive_session",
  "list_worktrees",
  "switch_worktree",
  "spawn_subagent",
  "list_subagents",
  "send_subagent_message",
  "wait_subagent",
  "stop_subagent",
]);

const TOOL_IDENTIFIER = /^[a-zA-Z0-9_-]+$/;
const TOOL_ACRONYMS = new Set(["lsp", "mcp", "ui", "id", "pr", "api"]);

/** Extract the bare tool name for an m4code MCP call, regardless of which harness formatted its title. */
export function m4codeToolName(call: ToolCall): string | null {
  const title = call.title.trim();
  for (const prefix of M4CODE_UNAMBIGUOUS_PREFIXES) {
    if (title.startsWith(prefix)) {
      const rest = title.slice(prefix.length);
      return TOOL_IDENTIFIER.test(rest) ? rest : null;
    }
  }
  if (call.details?.server === "m4code") {
    if (title.length === 0) return null;
    for (const prefix of M4CODE_AMBIGUOUS_PREFIXES) {
      if (title.startsWith(prefix) && title.length > prefix.length) {
        return title.slice(prefix.length);
      }
    }
    return title;
  }
  for (const prefix of M4CODE_AMBIGUOUS_PREFIXES) {
    if (title.startsWith(prefix)) {
      const rest = title.slice(prefix.length);
      if (KNOWN_M4CODE_TOOLS.has(rest)) return rest;
    }
  }
  return null;
}

export function isM4codeToolCall(call: ToolCall): boolean {
  return call.details?.server === "m4code" || m4codeToolName(call) !== null;
}

function humanizeToolName(name: string): string {
  const words = name.split(/[_-]+/).filter((word) => word.length > 0);
  if (words.length === 0) return name;
  return words
    .map((word, index) => {
      const lower = word.toLowerCase();
      if (TOOL_ACRONYMS.has(lower)) return lower.toUpperCase();
      return index === 0 ? `${lower[0]!.toUpperCase()}${lower.slice(1)}` : lower;
    })
    .join(" ");
}

/** `Changed 2 files and ran 1 command`: the two loudest actions, in the order a reader cares about them. */
export function summarizeTools(calls: ToolCall[]): WorkSummary {
  const counted = calls.filter((call) => !isHarnessStartCall(call));
  if (counted.length === 0) return { summary: "", failed: false };
  const counts = new Map<ToolAction, number>();
  for (const call of counted) {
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
  return { summary, failed: counted.some((call) => call.status === "Failed") };
}

/** A tool call has not settled yet. */
export function toolCallIsLive(call: ToolCall): boolean {
  return call.status === "Pending" || call.status === "Running";
}

export type WorkItem =
  | { kind: "tool"; index: number; call: ToolCall }
  | { kind: "thought"; index: number; text: string };

export type TimelineRow =
  | {
      kind: "user";
      key: string;
      index: number;
      text: string;
      ordinal: number;
      timestamp?: number | null;
      /** How the message arrived, when not straight from the composer. */
      origin?: EntryOrigin | null;
      /** Sent, and not yet in the host's conversation (`pendingSends.ts`). */
      pending?: boolean;
    }
  | { kind: "agent"; key: string; index: number; text: string; timestamp?: number | null }
  | {
      kind: "notice";
      key: string;
      index: number;
      text: string;
      error: boolean;
      event: NoticeEvent | null;
      threadId?: string | null;
      timestamp?: number | null;
    }
  | { kind: "boundary"; key: string; index: number; text: string }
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

export function buildTimeline(
  entries: Entry[],
  timestamps: ReadonlyArray<number | null> = [],
  origins: ReadonlyArray<EntryOrigin | null> = [],
): TimelineRow[] {
  const rows: TimelineRow[] = [];

  let pending: WorkItem[] = [];
  let start = 0;
  let seenUsers = 0;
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
      const ordinal = seenUsers;
      seenUsers += 1;
      // Skip hidden system/subagent prompts and strip hand-off transcripts.
      if (!isHiddenPrompt(entry.User)) {
        const typed = typedPart(entry.User);
        rows.push({
          kind: "user",
          key: `user-${index}`,
          index,
          text: typed ?? entry.User,
          ordinal,
          timestamp: timestamps[index] ?? null,
          origin: origins[index] ?? null,
        });
      }
    } else if ("Agent" in entry) {
      rows.push({
        kind: "agent",
        key: `agent-${index}`,
        index,
        text: entry.Agent,
        timestamp: timestamps[index] ?? null,
      });
    } else if ("Notice" in entry) {
      // Usage-limit errors live in the status strip above the composer, not as a duplicate timeline card.
      if (
        entry.Notice.error &&
        classifyNotice({ text: entry.Notice.text, error: true, event: entry.Notice.event ?? null }).kind === "limit"
      ) {
        return;
      }
      // Subagent report-back / limit notices are superseded by the live spawn notice itself.
      if (!entry.Notice.error && isSubagentReportNotice(entry.Notice.text)) {
        return;
      }
      rows.push({
        kind: "notice",
        key: `notice-${index}`,
        index,
        text: entry.Notice.text,
        error: entry.Notice.error,
        event: entry.Notice.event ?? null,
        threadId: entry.Notice.threadId ?? null,
        timestamp: timestamps[index] ?? null,
      });
    } else {
      rows.push({ kind: "boundary", key: `boundary-${index}`, index, text: entry.WorkspaceBoundary });
    }
  });

  flush();
  return rows;
}

export function userPromptText(entries: Entry[], index: number): string | null {
  return userPrompt(entries, index)?.text ?? null;
}

/** `userPromptText` with the entry it is in. */
export function userPrompt(entries: Entry[], index: number): { text: string; index: number } | null {
  for (let at = Math.min(index, entries.length - 1); at >= 0; at -= 1) {
    const entry = entries[at];
    if ("User" in entry && !isHiddenPrompt(entry.User)) {
      return { text: entry.User, index: at };
    }
  }
  return null;
}

/**
 * The checkpoint recorded for the turn that starts at `entryIndex`, and only that one. A message without its own
 * checkpoint (a visible slash command, say) must not rewind to the nearest earlier one: the confirmation names the
 * selected message, so restoring an earlier point would delete turns the user did not ask to lose.
 */
export function checkpointForEntry(
  checkpoints: Checkpoint[],
  entryIndex: number,
): Checkpoint | null {
  return checkpoints.find((checkpoint) => checkpoint.entryIndex === entryIndex) ?? null;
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

/** A call's title, humanized for m4code MCP tools and with the session's own folder cut off the paths in it. */
export function titleInCwd(call: ToolCall, cwd: string | null): string {
  const m4codeName = m4codeToolName(call);
  if (m4codeName !== null) {
    return TOOL_IDENTIFIER.test(m4codeName) ? humanizeToolName(m4codeName) : m4codeName;
  }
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
