/**
 * The protocol types that are stored as JSON, or as a name in a column. They are rebuilt field by field, so a row an
 * older build wrote comes out in today's shape, and what is written is byte for byte what the Rust host wrote.
 */
import type { ClientKind } from "@/protocol/ClientKind";
import type { Entry } from "@/protocol/Entry";
import type { EntryOrigin } from "@/protocol/EntryOrigin";
import type { GithubState } from "@/protocol/GithubState";
import type { HandoffTarget } from "@/protocol/HandoffTarget";
import type { Harness } from "@/protocol/Harness";
import type { NoticeEvent } from "@/protocol/NoticeEvent";
import type { Permission } from "@/protocol/Permission";
import type { ThreadStatus } from "@/protocol/ThreadStatus";
import type { ToolCall } from "@/protocol/ToolCall";
import type { ToolContent } from "@/protocol/ToolContent";
import type { ToolDetails } from "@/protocol/ToolDetails";

import * as d from "./decode.ts";

export const HARNESSES: readonly Harness[] = ["claude", "codex", "opencode", "antigravity", "vibe"];

export const harness = d.variant<Harness>(HARNESSES);

export const permission = d.variant<Permission>(["read-only", "auto", "full-access"], {
  plan: "read-only",
  ask: "read-only",
  manual: "read-only",
  dontAsk: "read-only",
  acceptEdits: "auto",
  bypassPermissions: "full-access",
});

export const threadStatus = d.variant<ThreadStatus>(["stopped", "starting", "idle", "working", "needsYou", "failed", "limited"]);
export const githubState = d.variant<GithubState>(["open", "closed", "merged"]);
export const clientKind = d.variant<ClientKind>(["desktop", "browser", "mobile"]);

const ORIGINS = ["steer", "session", "answer", "worktree", "limitHandoff", "limitResume", "startupResume", "githubCleanup", "retry", "check"] as const;

export const entryOrigin: d.Decoder<EntryOrigin> = (value) => {
  const fields = d.object(value, "internally tagged enum EntryOrigin");
  const tag = d.required(fields, "kind", d.string);
  const kind = tag === "steerRestart" ? "steer" : d.variant(ORIGINS)(tag);
  switch (kind) {
    case "session":
      return { kind, id: d.required(fields, "id", d.string), title: d.required(fields, "title", d.string) };
    case "worktree":
      return { kind, label: d.required(fields, "label", d.string) };
    case "limitHandoff":
      return { kind, harness: d.required(fields, "harness", d.string) };
    case "retry":
      return { kind, model: d.maybe(fields, "model", d.string), thinking: d.maybe(fields, "thinking", d.string) };
    default:
      return { kind };
  }
};

export const handoffTarget: d.Decoder<HandoffTarget> = (value) => {
  const fields = d.object(value, "struct HandoffTarget");
  return {
    harness: d.required(fields, "harness", harness),
    model: d.maybe(fields, "model", d.string),
    effort: d.maybe(fields, "effort", d.string),
  };
};

/** The one key and value of an externally tagged enum. */
function tagged(value: unknown): [string, unknown] {
  const entries = Object.entries(d.object(value, "string or map"));
  if (entries.length !== 1) throw new d.Invalid("expected a map with a single key");
  return entries[0]!;
}

const toolContent: d.Decoder<ToolContent> = (value) => {
  const [name, body] = tagged(value);
  if (name === "Text") return { Text: d.string(body) };
  const fields = d.object(body);
  if (name === "Image") return { Image: { mime: d.required(fields, "mime", d.string), data: d.required(fields, "data", d.string) } };
  if (name === "Diff") {
    return {
      Diff: {
        path: d.required(fields, "path", d.string),
        old: d.maybe(fields, "old", d.string),
        new: d.required(fields, "new", d.string),
      },
    };
  }
  throw d.unknownVariant(name, ["Text", "Image", "Diff"]);
};

const toolDetails: d.Decoder<ToolDetails> = (value) => {
  const fields = d.object(value, "struct ToolDetails");
  return {
    command: d.maybe(fields, "command", d.string),
    stdout: d.maybe(fields, "stdout", d.string),
    stderr: d.maybe(fields, "stderr", d.string),
    output: d.maybe(fields, "output", d.string),
    elapsed_ms: d.maybe(fields, "elapsed_ms", d.u64),
    exit_code: d.maybe(fields, "exit_code", d.i64),
    terminal_running: d.optional(fields, "terminal_running", d.boolean, false),
    end_line: d.maybe(fields, "end_line", d.u32),
    server: d.maybe(fields, "server", d.string),
    request: d.maybe(fields, "request", d.string),
    response: d.maybe(fields, "response", d.string),
  };
};

/** Details that say nothing are left out. */
const hasDetails = (details: ToolDetails): boolean => Object.values(details).some((value) => value !== null && value !== false);

const location = d.pair(d.string, d.nullable(d.u32));

const toolCall: d.Decoder<ToolCall> = (value) => {
  const fields = d.object(value, "struct ToolCall");
  const call: ToolCall = {
    id: d.required(fields, "id", d.string),
    title: d.required(fields, "title", d.string),
    kind: d.required(fields, "kind", d.string),
    status: d.required(fields, "status", d.variant(["Pending", "Running", "Done", "Failed", "Ended"] as const)),
    content: d.required(fields, "content", d.array(toolContent)),
    locations: d.required(fields, "locations", d.array(location)),
    subagent: d.maybe(fields, "subagent", d.string),
  };
  const child = d.maybe(fields, "child_thread_id", d.string);
  if (child !== null) call.child_thread_id = child;
  if (d.optional(fields, "background", d.boolean, false)) call.background = true;
  const details = Object.hasOwn(fields, "details") ? toolDetails(fields["details"]) : null;
  if (details !== null && hasDetails(details)) call.details = details;
  return call;
};

/** Legacy review notices are read as plain notices, without their event. */
const noticeEvent: d.Decoder<NoticeEvent | null> = (value) => {
  const fields = d.object(value, "struct NoticeEvent");
  const kind = d.required(fields, "kind", d.string);
  if (kind === "Review") return null;
  return {
    kind: d.variant(["Compaction", "Handoff"] as const)(kind),
    active: d.required(fields, "active", d.boolean),
  };
};

export const entry: d.Decoder<Entry> = (value) => {
  const [name, body] = tagged(value);
  switch (name) {
    case "User":
      return { User: d.string(body) };
    case "Agent":
      return { Agent: d.string(body) };
    case "Thought":
      return { Thought: d.string(body) };
    case "Tool":
      return { Tool: toolCall(body) };
    case "WorkspaceBoundary":
      return { WorkspaceBoundary: d.string(body) };
    case "Notice": {
      const fields = d.object(body);
      const notice: Extract<Entry, { Notice: unknown }>["Notice"] = {
        text: d.required(fields, "text", d.string),
        error: d.required(fields, "error", d.boolean),
      };
      const event = d.maybe(fields, "event", noticeEvent);
      if (event !== null) notice.event = event;
      const thread = d.maybe(fields, "threadId", d.string);
      if (thread !== null) notice.threadId = thread;
      return { Notice: notice };
    }
    default:
      throw d.unknownVariant(name, ["User", "Agent", "Thought", "Tool", "Notice", "WorkspaceBoundary"]);
  }
};
