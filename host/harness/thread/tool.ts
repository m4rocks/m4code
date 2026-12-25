import type { ToolCall } from "@/protocol/ToolCall";
import type { ToolContent } from "@/protocol/ToolContent";
import type { ToolDetails } from "@/protocol/ToolDetails";
import type { ToolStatus } from "@/protocol/ToolStatus";

import { at, count, integer, isObject, list, text } from "../../base/json.ts";
import { byteLength, firstBytes } from "../../base/text.ts";
import { m4codeToolName } from "../../mcp/tool-names.ts";

/** A tool call, changed by the updates its agent sends. Only the fields an update carries change. */

const PREVIEW_BYTES = 65_536;
const IMAGE_BYTES = 8 * 1024 * 1024;
const IMAGES = ["image/png", "image/jpeg", "image/webp"];

const STATUSES: Readonly<Record<string, ToolStatus>> = {
  pending: "Pending",
  in_progress: "Running",
  completed: "Done",
  failed: "Failed",
};

const NO_DETAILS: ToolDetails = {
  command: null,
  stdout: null,
  stderr: null,
  output: null,
  elapsed_ms: null,
  exit_code: null,
  terminal_running: false,
  end_line: null,
  server: null,
  request: null,
  response: null,
};

export function detailsOf(call: ToolCall): ToolDetails {
  return call.details ?? NO_DETAILS;
}

/** The call with these details, which are left out when they say nothing. */
export function withDetails(call: ToolCall, details: ToolDetails): ToolCall {
  const empty = (Object.keys(NO_DETAILS) as (keyof ToolDetails)[]).every((key) => details[key] === NO_DETAILS[key]);
  if (!empty) return { ...call, details };
  const { details: _, ...rest } = call;
  return rest;
}

/** The folder a command said it runs in: for resolving what it touched while the call is live, never stored. */
export function commandFolder(kind: string, update: unknown): string | null {
  if (kind !== "execute") return null;
  const raw = at(update, "rawInput");
  return text(isObject(raw) && Object.hasOwn(raw, "workdir") ? raw["workdir"] : at(raw, "cwd"));
}

function applyShell(details: ToolDetails, update: unknown): void {
  const raw = at(update, "rawInput");
  const out = at(update, "rawOutput");
  details.command = text(at(raw, "command")) ?? text(at(raw, "cmd")) ?? details.command;
  details.stdout = text(at(out, "stdout")) ?? details.stdout;
  details.stderr = text(at(out, "stderr")) ?? details.stderr;
  const terminal = at(update, "_meta", "terminal_output_delta");
  const delta = text(at(terminal, "data"));
  const snapshot = text(at(update, "_meta", "terminal_output", "data"));
  const answer = text(out) ?? text(at(out, "formatted_output")) ?? text(at(out, "output"));
  if (delta !== null) {
    const stream = at(terminal, "stream");
    const key = stream === "stdout" || stream === "stderr" ? stream : "output";
    details[key] = (details[key] ?? "") + delta;
  } else if (snapshot !== null) {
    details.output = snapshot;
  } else if (text(at(out, "stdout")) !== null || text(at(out, "stderr")) !== null) {
    details.output = null;
  } else if (answer !== null) {
    details.output = answer;
  }
  details.exit_code = integer(at(out, "exitCode")) ?? integer(at(out, "exit_code")) ?? details.exit_code;
}

/** The MCP server a call goes to: from the harness's own words, or its name in the title. */
function serverOf(update: unknown): string | null {
  const title = text(at(update, "name")) ?? text(at(update, "title"));
  const named = title === null ? null : (/^mcp__(.*?)__/s.exec(title)?.[1] ?? null);
  return (
    text(at(update, "_meta", "claudeCode", "mcp", "server")) ??
    named ??
    // Adapters that rewrite their MCP calls name the server themselves.
    text(at(update, "_meta", "m4code", "mcpServer")) ??
    // Antigravity, OpenCode and Vibe pass m4code's own titles through without naming the server.
    (title !== null && m4codeToolName(title) !== null ? "m4code" : null)
  );
}

function preview(value: unknown): string {
  const json = JSON.stringify(value, null, 2);
  return byteLength(json) > PREVIEW_BYTES ? `${firstBytes(json, PREVIEW_BYTES)}\n[Preview truncated]` : json;
}

function applyDetails(before: ToolDetails, kind: string, update: unknown): ToolDetails {
  const details = { ...before };
  const raw = at(update, "rawInput");
  const out = at(update, "rawOutput");
  if (kind === "execute") applyShell(details, update);
  details.server = serverOf(update) ?? details.server;
  if (kind === "read") {
    const offset = count(at(raw, "offset"));
    const limit = count(at(raw, "limit"));
    if (offset !== null && limit !== null && limit > 0 && offset + limit - 1 <= 0xffff_ffff) details.end_line = offset + limit - 1;
  }
  const delta = text(at(update, "_meta", "mcp_output_delta", "data"));
  if (delta !== null) details.response = (details.response ?? "") + delta;
  if (details.server !== null || kind === "fetch") {
    if (raw !== undefined && raw !== null) details.request = preview(raw);
    if (out !== undefined && out !== null) details.response = preview(out);
  }
  return details;
}

/** A terminal the call shows stays live after its command returned, until it says it exited. */
function settleShell(status: ToolStatus, details: ToolDetails, update: unknown): ToolStatus {
  if (isObject(at(update, "_meta", "terminal_info"))) details.terminal_running = true;
  const exit = at(update, "_meta", "terminal_exit");
  if (isObject(exit)) details.exit_code = integer(at(exit, "exit_code")) ?? details.exit_code;
  if (isObject(exit) || details.exit_code !== null) {
    details.terminal_running = false;
    const failed = (details.exit_code ?? 0) !== 0 || text(at(exit, "signal")) !== null || status === "Failed";
    return failed ? "Failed" : "Done";
  }
  // A background Bash call is complete before its command exits.
  return details.terminal_running && status === "Done" ? "Running" : status;
}

/** `call` with what `update` says. */
export function mergeTool(call: ToolCall, update: unknown): ToolCall {
  const next: ToolCall = {
    ...call,
    title: text(at(update, "title")) ?? call.title,
    kind: text(at(update, "kind")) ?? call.kind,
    status: STATUSES[text(at(update, "status")) ?? ""] ?? call.status,
    subagent: subagentType(update) ?? call.subagent,
  };
  const content = at(update, "content");
  if (Array.isArray(content)) next.content = content.map(toolContent).filter((part) => part !== null);
  const locations = list(at(update, "locations")).flatMap((place): [string, number | null][] => {
    const path = text(at(place, "path"));
    return path === null ? [] : [[path, count(at(place, "line"))]];
  });
  if (locations.length > 0) next.locations = locations;
  const details = applyDetails(detailsOf(call), next.kind, update);
  if (next.kind === "execute") next.status = settleShell(next.status, details, update);
  return withDetails(next, details);
}

/**
 * The agent type a tool call starts, when it starts one of the harness's own subagents: Claude Code's Agent tool,
 * OpenCode's task tool, Codex's `spawnAgent`, or Antigravity's `invoke_subagent`.
 */
function subagentType(update: unknown): string | null {
  const input = at(update, "rawInput");
  const named = text(at(update, "_meta", "m4code", "subagent")) || text(at(input, "subagent_type"));
  if (named) return named;
  const role = text(at(input, "Role"));
  if (role && text(at(input, "Prompt")) !== null) return role;
  if (Array.isArray(at(input, "Subagents"))) return "antigravity";
  const title = at(update, "title");
  const starts =
    at(update, "kind") === "think" &&
    text(at(input, "prompt")) !== null &&
    (text(at(input, "description")) !== null || title === "Agent" || title === "Task");
  return starts ? "general-purpose" : null;
}

function toolContent(item: unknown): ToolContent | null {
  const type = at(item, "type");
  if (type === "diff") {
    const path = text(at(item, "path"));
    return path === null ? null : { Diff: { path, old: text(at(item, "oldText")), new: text(at(item, "newText")) ?? "" } };
  }
  if (type !== "content") return null;
  const content = at(item, "content");
  if (at(content, "type") !== "image") {
    const said = text(at(content, "text"));
    return said === null ? null : { Text: said };
  }
  const mime = text(at(content, "mimeType"));
  const data = text(at(content, "data"));
  return mime !== null && data !== null && IMAGES.includes(mime) && data.length <= IMAGE_BYTES ? { Image: { mime, data } } : null;
}
