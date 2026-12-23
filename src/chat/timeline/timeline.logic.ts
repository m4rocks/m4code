import type { Checkpoint } from "@/protocol/Checkpoint";
import type { Entry } from "@/protocol/Entry";
import type { EntryOrigin } from "@/protocol/EntryOrigin";
import type { NoticeEvent } from "@/protocol/NoticeEvent";
import type { ToolCall } from "@/protocol/ToolCall";

import { classifyNotice, parseSubagentNotice } from "./notice.logic";
import { isHiddenPrompt, typedPart } from "./report.logic";

/**
 * Turns a conversation into timeline rows. Consecutive tool calls and thoughts fold into one work group, so a
 * long turn reads as a compact log instead of thirty lines; everything else keeps its own row. Checkpoints land
 * between turns, before the entry the turn started at.
 */

export type ToolAction = "read" | "edit" | "execute" | "search" | "fetch" | "think" | "other";

/** ACP's tool kinds, plus the near-synonyms some agents use for edits. */
const TOOL_ACTIONS = new Map<string, ToolAction>([
  ["read", "read"],
  ["edit", "edit"],
  ["write", "edit"],
  ["delete", "edit"],
  ["move", "edit"],
  ["execute", "execute"],
  ["search", "search"],
  ["fetch", "fetch"],
  ["think", "think"],
]);

export function toolAction(kind: string): ToolAction {
  return TOOL_ACTIONS.get(kind.toLowerCase()) ?? "other";
}

/** The host's synthetic tool call for a harness adapter starting, drawn like any other tool call. */
export function isHarnessStartCall(call: ToolCall): boolean {
  return call.id.startsWith("m4code:start:");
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
  | { kind: "work"; key: string; index: number; items: WorkItem[] };

export function buildTimeline(
  entries: Entry[],
  timestamps: ReadonlyArray<number | null> = [],
  origins: ReadonlyArray<EntryOrigin | null> = [],
): TimelineRow[] {
  const rows: TimelineRow[] = [];

  let seenUsers = 0;
  let work: WorkItem[] | null = null;

  entries.forEach((entry, index) => {
    if ("Tool" in entry || "Thought" in entry) {
      if (work === null) {
        work = [];
        rows.push({ kind: "work", key: `work-${index}`, index, items: work });
      }
      work.push("Tool" in entry ? { kind: "tool", index, call: entry.Tool } : { kind: "thought", index, text: entry.Thought });
      return;
    }

    work = null;
    if ("User" in entry) {
      const ordinal = seenUsers;
      seenUsers += 1;
      // Skip hidden system/subagent prompts and strip hand-off transcripts.
      if (!isHiddenPrompt(entry.User)) {
        rows.push({
          kind: "user",
          key: `user-${index}`,
          index,
          text: typedPart(entry.User) ?? entry.User,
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
      const { text, error } = entry.Notice;
      const event = entry.Notice.event ?? null;
      if (error && classifyNotice({ text, error, event }).kind === "limit") return;
      // Subagent report-back / limit notices are superseded by the live spawn notice itself.
      const action = error ? undefined : parseSubagentNotice(text)?.action;
      if (action === "reported" || action === "limited") return;
      rows.push({
        kind: "notice",
        key: `notice-${index}`,
        index,
        text,
        error,
        event,
        threadId: entry.Notice.threadId ?? null,
        timestamp: timestamps[index] ?? null,
      });
    } else {
      rows.push({ kind: "boundary", key: `boundary-${index}`, index, text: entry.WorkspaceBoundary });
    }
  });

  return rows;
}

/** The user's own message at or before `index`, with the entry it is in. */
export function userPrompt(entries: Entry[], index: number): { text: string; index: number } | null {
  for (let at = Math.min(index, entries.length - 1); at >= 0; at -= 1) {
    const entry = entries[at];
    if ("User" in entry && !isHiddenPrompt(entry.User)) {
      return { text: typedPart(entry.User) ?? entry.User, index: at };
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

/** The folder a session runs in, as the start of the paths under it; null when there is none to cut off. */
function folderPrefix(cwd: string | null): string | null {
  const base = (cwd ?? "").replace(/\/+$/, "").replace(/\\/g, "/");
  return base === "" ? null : `${base}/`;
}

/** A call's title, humanized for m4code MCP tools and with the session's own folder cut off the paths in it. */
export function titleInCwd(call: ToolCall, cwd: string | null): string {
  const m4codeName = m4codeToolName(call);
  if (m4codeName !== null) {
    return TOOL_IDENTIFIER.test(m4codeName) ? humanizeToolName(m4codeName) : m4codeName;
  }
  const title = call.title || call.kind || "Tool";
  const base = folderPrefix(cwd);
  return base === null ? title : title.replaceAll(`file://${base}`, "").replaceAll(base, "");
}

/** `src/a.ts:L42-L48`, `src/a.ts:L42`, `src/a.ts`: the label of a location chip, relative to the session's folder. */
export function locationLabel(
  path: string,
  line: number | null,
  endLine: number | null,
  cwd: string | null,
): string {
  const full = path.replace(/^file:\/\//, "").replace(/\\/g, "/");
  const base = folderPrefix(cwd);
  const relative = base !== null && full.startsWith(base) ? full.slice(base.length) : full;
  if (line === null) return relative;
  return `${relative}:L${line}${endLine !== null && endLine > line ? `-L${endLine}` : ""}`;
}

/** The text fields of a call's details, labelled as the old app labelled them. */
export function labeledOutput(call: ToolCall): [string, string][] {
  const { stdout, stderr, output, request, response } = call.details ?? {};
  const fields = [["stdout", stdout], ["stderr", stderr], ["Output", output], ["Request", request], ["Response", response]] as const;
  return fields.flatMap(([label, text]): [string, string][] => (text ? [[label, text]] : []));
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
