// What Claude's subagents do, shown inside the Agent call that started each one.
//
// Claude Code runs a subagent's steps as messages carrying `parent_tool_use_id` (the bridge asks for their text too,
// with `forwardSubagentText`), and nowadays starts most subagents in the background: the Agent call's result comes
// back at once ("Async agent launched"), and the agent's end arrives later as a `task_notification`. So the call stays
// running until then, and its content is a log of the agent's steps.
//
// m4code's own custom subagents (Codex, Antigravity, OpenCode, answered by the mod) reach the SDK only when their step
// ends. The mod writes what they do so far to `<M4CODE_SUBAGENT_LOG_DIR>/<agent id>.log`, and the agent id is the
// task id `task_started` names, so the log of a running one is read from there.

import { readFile } from "node:fs/promises";
import { join } from "node:path";

const LOG_CHARS = 24 * 1024; // the tail of a log the call shows
const LINE_CHARS = 400; // one step's line
const AGENT_TOOLS = ["Agent", "Task"];
const ASYNC_LAUNCH = "Async agent launched";

export const isAgentTool = (name) => AGENT_TOOLS.includes(name);

/** Whether an Agent call's result only says the agent went on in the background. */
export function launchedInBackground(text, toolUseResult) {
  if (toolUseResult && typeof toolUseResult === "object" && (toolUseResult.isAsync === true || toolUseResult.status === "async_launched")) return true;
  return typeof text === "string" && text.startsWith(ASYNC_LAUNCH);
}

function oneLine(text) {
  const line = String(text ?? "").replace(/\s+/g, " ").trim();
  return line.length > LINE_CHARS ? line.slice(0, LINE_CHARS - 1) + "…" : line;
}

function tail(text) {
  return text.length > LOG_CHARS ? "…" + text.slice(text.length - LOG_CHARS) : text;
}

export class Subagents {
  /** `title(name, input)` names a step as the conversation names a tool call. */
  constructor(title) {
    this.title = title;
  }

  calls = new Map(); // Agent call id -> { steps, said, live, task, background, done }
  roots = new Map(); // Agent call id inside a subagent -> the top-level Agent call it runs under
  tasks = new Map(); // task id -> top-level Agent call id

  /** A top-level Agent call started. */
  start(id) {
    if (!this.calls.has(id)) this.calls.set(id, { steps: [], said: "", live: null, task: null, background: false, done: false });
  }

  has(id) {
    return this.calls.has(id);
  }

  call(id) {
    return this.calls.get(id);
  }

  /** The top-level Agent call a message with this `parent_tool_use_id` belongs to, if it is one of ours. */
  rootOf(parent) {
    const root = this.roots.get(parent) ?? parent;
    return this.calls.has(root) ? root : null;
  }

  /** A subagent's message (`parent_tool_use_id` set). Returns the Agent call whose log changed, or null. */
  message(m) {
    const root = this.rootOf(m.parent_tool_use_id);
    if (!root) return null;
    const call = this.calls.get(root);
    const blocks = Array.isArray(m.message?.content) ? m.message.content : [];
    let changed = false;
    for (const b of blocks) {
      if (m.type === "assistant" && b.type === "text" && b.text?.trim()) {
        call.steps.push(b.text.trim());
        call.said = b.text.trim();
        changed = true;
      } else if (m.type === "assistant" && b.type === "tool_use") {
        if (isAgentTool(b.name)) this.roots.set(b.id, root);
        call.steps.push(`▸ ${oneLine(this.title(b.name, b.input ?? {}))}`);
        changed = true;
      } else if (m.type === "user" && b.type === "tool_result" && b.is_error === true) {
        const text = typeof b.content === "string" ? b.content : (b.content ?? []).filter((c) => c.type === "text").map((c) => c.text).join(" ");
        call.steps.push(`  ✗ ${oneLine(text.replace(/<\/?tool_use_error>/g, ""))}`);
        changed = true;
      }
    }
    return changed ? root : null;
  }

  /**
   * A `task_*` system message. Returns `{ id, ended }` for an Agent call it changed: `ended` is the notification's
   * status once the agent finished. Other tasks (shells, workflows) are left to their own handling.
   */
  task(m) {
    const byTool = m.tool_use_id && this.calls.has(m.tool_use_id) ? m.tool_use_id : null;
    const id = byTool ?? this.tasks.get(m.task_id);
    if (!id) return null;
    const call = this.calls.get(id);
    if (m.subtype === "task_started") {
      if (m.task_type && m.task_type !== "local_agent") return null;
      call.task = m.task_id;
      this.tasks.set(m.task_id, id);
      if (m.is_backgrounded) call.background = true;
      return { id };
    }
    if (m.subtype === "task_updated" && m.patch?.is_backgrounded) {
      call.background = true;
      return { id };
    }
    if (m.subtype === "task_progress" && m.summary) {
      call.summary = oneLine(m.summary);
      return { id };
    }
    if (m.subtype === "task_notification") {
      call.done = true;
      if (!call.said && m.summary) call.said = m.summary;
      this.tasks.delete(m.task_id);
      return { id, ended: m.status };
    }
    return null;
  }

  /** The Agent calls still running in the background, with their task ids. */
  running() {
    return [...this.calls.entries()].filter(([, c]) => c.background && !c.done && c.task).map(([id, c]) => ({ id, task: c.task }));
  }

  /** Reads the mod's log of each custom subagent still running; returns the calls whose log changed. */
  async readLive(dir) {
    if (!dir) return [];
    const changed = [];
    for (const { id, task } of this.running()) {
      if (!/^[A-Za-z0-9_-]+$/.test(task)) continue;
      const text = await readFile(join(dir, `${task}.log`), "utf8").catch(() => null);
      const call = this.calls.get(id);
      if (text !== null && text !== call.live && !call.done) {
        call.live = text;
        changed.push(id);
      }
    }
    return changed;
  }

  /** What the call shows: the agent's steps so far, and once it ended, what it said last. */
  content(id, result) {
    const call = this.calls.get(id);
    if (!call) return result ?? "";
    const log = call.live?.trim() ? call.live.trim() : call.steps.join("\n");
    const parts = [];
    if (log) parts.push(tail(log));
    if (!call.done && call.summary) parts.push(call.summary);
    const last = result ?? (call.done ? call.said : "");
    if (last && !log.endsWith(last)) parts.push(last);
    return parts.join("\n\n");
  }

  forget(id) {
    const call = this.calls.get(id);
    if (call?.task) this.tasks.delete(call.task);
    this.calls.delete(id);
    for (const [nested, root] of this.roots) if (root === id) this.roots.delete(nested);
  }
}
