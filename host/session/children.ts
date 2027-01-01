import type { Entry } from "@/protocol/Entry";
import type { ThreadStatus } from "@/protocol/ThreadStatus";
import type { ToolCall } from "@/protocol/ToolCall";
import type { ToolStatus } from "@/protocol/ToolStatus";

import { at, isObject, list, text } from "../base/json.ts";
import { firstChars } from "../base/text.ts";
import type { Adapter } from "../harness/adapter.ts";
import { notice } from "../harness/thread/entry.ts";
import { Thread } from "../harness/thread/thread.ts";
import { detailsOf } from "../harness/thread/tool.ts";
import { Owed } from "./owed.ts";
import type { SessionHost } from "./ports.ts";
import { currentStepOf } from "./rules.ts";

/** What the children need of the session that started them. */
export interface ParentSession {
  readonly host: SessionHost;
  readonly id: string;
  readonly adapter: Adapter;
  readonly folder: () => string;
  readonly thread: Thread;
  /** Entry `at` of the parent's conversation changed. */
  readonly changed: (at: number) => void;
  /** Something of a child's waits to be sent to clients. */
  readonly schedule: () => void;
}

interface Child {
  readonly threadId: string;
  readonly thread: Thread;
  readonly owed: Owed;
  status: ThreadStatus;
  /** Runs on after the parent's turn. */
  background: boolean;
  /** The conversation it runs in, for an agent whose subagents report back later. */
  conversation: string | null;
  /** The message that sets it running again has its card already. */
  noted: boolean;
}

const isWorking = (status: ThreadStatus) => status === "starting" || status === "working";
const words = (value: unknown): string | null => text(value)?.trim() || null;
/** The longest title a row takes. */
const TITLE_CHARS = 120;

/** What harnesses title a call that starts a subagent when they have nothing to say about it. */
const GENERIC_TITLES = new Set([
  "",
  "Agent",
  "Task",
  "spawnAgent",
  "Subagent",
  ...["invoke_subagent", "start_subagent"].flatMap((name) => [name, `Run ${name}`, `Running ${name}`, `Run ${name}?`]),
]);
const MANAGE_TITLES = new Set(["manage_subagents", "Run manage_subagents", "Running manage_subagents", "Run manage_subagents?"]);
const ALL_STOPPED = "All your subagents and background tasks have been stopped";

const STATUS_OF_CALL: Readonly<Record<ToolStatus, ThreadStatus>> = {
  Pending: "working",
  Running: "working",
  Done: "idle",
  Failed: "failed",
  Ended: "stopped",
};

/** What an ACP `subagent_update` says about a child, or null for a state this client does not know. */
function statusOfState(state: unknown): { status: ThreadStatus; reason: string | null } | null {
  const error = words(at(state, "error", "message"));
  switch (at(state, "state")) {
    case "running":
      return { status: "working", reason: null };
    case "requires_action":
      return { status: "needsYou", reason: null };
    case "unknown":
      return { status: "stopped", reason: null };
    case "idle": {
      const stop = text(at(state, "stopReason"));
      if (stop === "error") return { status: "failed", reason: error ?? "Subagent failed." };
      if (stop === "refusal" || stop === "max_tokens" || stop === "max_turn_requests") return { status: "failed", reason: error ?? stop };
      return stop === "cancelled" ? { status: "stopped", reason: "Stopped" } : { status: "idle", reason: null };
    }
    default:
      return null;
  }
}

/** What a finished call answered, as text. */
function answerOf(call: ToolCall): string {
  const parts = call.content.flatMap((part) => ("Text" in part && part.Text.trim() !== "" ? [part.Text] : []));
  const output = detailsOf(call).output;
  return parts.length === 0 && output !== null && output.trim() !== "" ? output : parts.join("\n\n");
}

/**
 * The subagents an agent runs by itself, each shown as a session of its own under the parent, so it looks and opens like
 * one m4code started. Keyed by the parent's call that started it, or by the child's own ACP session.
 */
export class NativeChildren {
  readonly #parent: ParentSession;
  readonly #children = new Map<string, Child>();
  /** Stop requests whose result has not come yet. ACP may send the arguments and the result separately. */
  readonly #stops = new Map<string, unknown>();

  constructor(parent: ParentSession) {
    this.#parent = parent;
  }

  has(key: string): boolean {
    return this.#children.has(key);
  }

  /** A tool call of the child with this key. */
  tool(key: string, toolId: string): ToolCall | null {
    return this.#children.get(key)?.thread.tool(toolId) ?? null;
  }

  /** Forget them all, after a rewind. Their rows stay. */
  clear(): void {
    this.#children.clear();
  }

  /** The parent's call whose subagent sent this update, if one did. */
  sender(update: unknown): string | null {
    const named = text(at(update, "_meta", "m4code", "subagentCallId"));
    if (named) return named;
    if (this.#parent.adapter.protocol.startedConversation === null) return null;
    const kind = at(update, "sessionUpdate");
    if (kind !== "tool_call" && kind !== "tool_call_update") return null;
    // agy forwards its children's tool calls onto the parent's session as `<conversation>:<call>`.
    const [, conversation] = /^([^:]+):./s.exec(text(at(update, "toolCallId")) ?? "") ?? [];
    if (conversation === undefined) return null;
    for (const [key, child] of this.#children) if (child.conversation === conversation) return key;
    return null;
  }

  /** The child with this key, made when it is new. */
  #ensure(key: string, title: string | null, model: string | null): Child {
    const known = this.#children.get(key);
    if (known !== undefined) return known;
    const { host, id, adapter, thread, folder, changed } = this.#parent;
    const parent = host.db.thread(id);
    const row = {
      ...host.newThread(folder(), parent?.projectId ?? null, adapter.harness),
      title: firstChars(title?.trim() || "Subagent", TITLE_CHARS),
      model: model?.trim() || (parent?.model ?? null),
      effort: parent?.effort ?? null,
      permission: parent?.permission ?? null,
      status: "working" as const,
      lastVisitedAt: null,
      parentId: id,
      worktree: parent?.worktree ?? null,
      native: true,
      ...(parent?.projectOnly === true ? { projectOnly: true } : {}),
    };
    host.db.insertThread(row);
    host.publishNew(row);
    changed(thread.subagentNotice(`Spawned subagent ${row.title} (${adapter.name}).`, row.id));
    const child: Child = { threadId: row.id, thread: new Thread(), owed: new Owed(), status: "working", background: false, conversation: null, noted: false };
    this.#children.set(key, child);
    return child;
  }

  /** The card for a subagent sent a new message: resumed when it had finished, messaged while it works. */
  #note(child: Child, what: "Resumed" | "Messaged"): void {
    const { host, adapter, thread, changed } = this.#parent;
    const title = host.db.thread(child.threadId)?.title ?? "Subagent";
    changed(thread.subagentNotice(`${what} subagent ${title} (${adapter.name}).`, child.threadId));
  }

  #push(child: Child, entry: Entry): void {
    child.owed.changed(child.thread.entries.push(entry) - 1);
    this.#parent.schedule();
  }

  #name(child: Child, title: string): void {
    if (this.#parent.host.db.setTitle(child.threadId, firstChars(title, TITLE_CHARS))) this.#parent.host.publishRow(child.threadId);
  }

  /** Show a child's status on its row, which stops saying what it is at once it stops working. */
  #show(child: Child, status: ThreadStatus, reason: string | null): void {
    const { host } = this.#parent;
    // One that had finished and runs again was resumed, however the agent did it.
    const finished = !isWorking(child.status) && child.status !== "needsYou";
    if (finished && isWorking(status)) {
      if (!child.noted) this.#note(child, "Resumed");
      child.noted = false;
    }
    child.status = status;
    host.db.setStatus(child.threadId, status, reason, false);
    if (!isWorking(status)) host.setCurrentStep(child.threadId, null);
    host.publishRow(child.threadId);
  }

  /** An update of a child's own conversation. */
  apply(key: string, update: unknown): void {
    const { host, folder, schedule } = this.#parent;
    const child = this.#ensure(key, text(at(update, "_meta", "m4code", "subagentTitle")), null);
    const index = child.thread.apply(update);
    if (index === null) return;
    const entry = child.thread.entryAt(index);
    if (entry !== undefined && "Tool" in entry) {
      host.github.observe(child.threadId, folder(), entry, child.thread.toolFolder(entry.Tool.id));
    }
    child.owed.changed(index);
    schedule();
  }

  /** An update addressed to a child's own ACP session. */
  onSessionUpdate(key: string, given: unknown): void {
    const { protocol } = this.#parent.adapter;
    if (protocol.ignoreUpdate(given)) return;
    const update = protocol.rewriteUpdate(given);
    const child = this.#children.get(key);
    switch (at(update, "sessionUpdate")) {
      case "subagent_update":
        this.announce(update);
        return;
      case "session_message":
        if (child !== undefined) this.#message(key, child, update);
        return;
      case "config_option_update":
        if (child !== undefined) this.#options(child, update);
        return;
      case "session_info_update": {
        const title = words(at(update, "title"));
        if (child !== undefined && title !== null) this.#name(child, title);
        return;
      }
      default:
        this.apply(key, update);
    }
  }

  #options(child: Child, update: unknown): void {
    let model: string | null = null;
    let effort: string | null = null;
    for (const option of list(at(update, "configOptions"))) {
      const [category, id, value] = [at(option, "category"), at(option, "id"), words(at(option, "currentValue"))];
      if (category === "model" || id === "model") model = value;
      else if (category === "thought_level" || id === "reasoning_effort" || id === "effort") effort = value;
    }
    if (model === null && effort === null) return;
    this.#parent.host.db.setOptions(child.threadId, model, effort, null);
    this.#parent.host.publishRow(child.threadId);
  }

  /** A message another session sent this child: its prompt. */
  #message(key: string, child: Child, update: unknown): void {
    const recipient = text(at(update, "recipientSessionId"));
    if (at(update, "senderSessionId") === key || (recipient !== null && recipient !== key)) return;
    const said = list(at(update, "content")).flatMap((block) => (at(block, "type") === "text" ? [text(at(block, "text")) ?? ""] : []));
    const prompt = said.join("\n").trim();
    if (prompt === "") return;
    // The first is what started it, which has its card.
    if (child.thread.entries.length > 0) {
      const working = isWorking(child.status) || child.status === "needsYou";
      this.#note(child, working ? "Messaged" : "Resumed");
      child.noted = !working;
      this.#parent.schedule();
    }
    this.#push(child, { User: prompt });
  }

  /** A standard ACP `subagent_update`, sent on the parent's session or another child's. */
  announce(update: unknown): void {
    const key = words(at(update, "sessionId"));
    if (key === null) return;
    const title = (text(at(update, "title")) ?? text(at(update, "description")))?.trim() || null;
    const child = this.#ensure(key, title, null);
    if (title !== null) this.#name(child, title);
    const state = at(update, "state");
    if (text(at(state, "state")) === null) {
      // An announcement without a state keeps the child alive across the parent's turns until one arrives.
      child.background = true;
      return;
    }
    const next = statusOfState(state);
    if (next === null) return;
    child.background = next.status === "working" || next.status === "needsYou";
    if (child.status !== next.status) this.#show(child, next.status, next.reason);
  }

  /** Entry `index` of the parent is a call that runs a subagent, and `update` just changed it. */
  sync(index: number, update: unknown): void {
    const { thread, adapter, changed } = this.#parent;
    const entry = thread.entries[index];
    if (entry === undefined || !("Tool" in entry)) return;
    let call = entry.Tool;
    const change = (next: Partial<ToolCall>) => {
      call = { ...call, ...next };
      thread.entries[index] = { Tool: call };
      changed(index);
    };
    const input = at(update, "rawInput");
    const title = GENERIC_TITLES.has(call.title) ? call.subagent : call.title;
    const child = this.#ensure(call.id, title, text(at(input, "model")));
    // Making the child can have added a line above, never moved this one.
    if (call.child_thread_id !== child.threadId) change({ child_thread_id: child.threadId });
    if (title !== null && title.trim() !== "") this.#name(child, title.trim());

    const { status } = call;
    const answer = answerOf(call);
    const conversation = status === "Done" ? (adapter.protocol.startedConversation?.(answer) ?? null) : null;
    const runsOn = conversation !== null;
    child.background ||= call.background === true || runsOn;
    // The call that started it is done, but the subagent has only begun.
    if (runsOn) {
      child.conversation = conversation;
      change({ background: true, status: "Running" });
    }
    const prompt = (text(at(input, "prompt")) ?? text(at(input, "Prompt")) ?? text(at(input, "brief")))?.trim();
    if (prompt && child.thread.entries.length === 0) this.#push(child, { User: prompt });
    if (!runsOn && (status === "Done" || status === "Failed") && answer !== "") {
      const replied = child.thread.entries.some((said) => "Agent" in said && said.Agent.trim() !== "");
      if (!replied) this.#push(child, status === "Failed" ? notice(answer, true) : { Agent: answer });
    }
    const next = runsOn ? "working" : STATUS_OF_CALL[status];
    if (child.status !== next) this.#show(child, next, next === "stopped" ? "Stopped" : null);
  }

  /**
   * For an agent whose subagents run on by themselves: end those a stop request ended, those a stop-all notice covers,
   * and those that just reported back.
   */
  settleReported(update: unknown): void {
    if (this.#parent.adapter.protocol.startedConversation === null || this.#children.size === 0) return;
    const stopped = this.#completedStop(update);
    const action = at(stopped, "Action");
    const killed = action === "kill" ? list(at(stopped, "ConversationIds")) : [];
    const said = [at(update, "content", "text"), at(update, "rawOutput"), ...list(at(update, "content")).map((part) => at(part, "content", "text"))].flatMap((part) => text(part) ?? []);
    const all = action === "kill_all" || said.some((part) => part.includes(ALL_STOPPED));
    const senders = new Set(said.flatMap((part) => part.split(/\s+/)));
    for (const [key, child] of this.#children) {
      if (!isWorking(child.status) || child.conversation === null) continue;
      if (all || killed.includes(child.conversation)) this.#settle(key, child, "stopped", "Ended");
      else if (senders.has(`sender=${child.conversation}`)) this.#settle(key, child, "idle", "Done");
    }
  }

  /** The arguments of a stop request this update completed. One that failed leaves its subagents running. */
  #completedStop(update: unknown): unknown {
    const id = text(at(update, "toolCallId"));
    const call = id === null ? null : this.#parent.thread.tool(id);
    if (id === null || call === null) return null;
    const input = at(update, "rawInput");
    if (MANAGE_TITLES.has(call.title) && isObject(input) && (at(input, "Action") === "kill" || at(input, "Action") === "kill_all")) this.#stops.set(id, input);
    if (call.status !== "Done" && call.status !== "Failed" && call.status !== "Ended") return null;
    const request = this.#stops.get(id);
    this.#stops.delete(id);
    return call.status === "Done" ? request : null;
  }

  #settle(key: string, child: Child, status: ThreadStatus, callStatus: ToolStatus): void {
    child.background = false;
    this.#show(child, status, status === "stopped" ? "Stopped" : null);
    const { thread, changed } = this.#parent;
    const index = thread.entries.findIndex((entry) => "Tool" in entry && entry.Tool.id === key);
    const entry = thread.entries[index];
    if (entry === undefined || !("Tool" in entry)) return;
    const { background: _, ...call } = entry.Tool;
    thread.entries[index] = { Tool: { ...call, status: callStatus } };
    changed(index);
  }

  /** The parent's turn, or its agent, ended: so did its children, apart from those that run on when `all` is false. */
  end(all: boolean): void {
    this.#stops.clear();
    for (const child of this.#children.values()) {
      if (child.background && !all) continue;
      if (child.owed.settleTools(child.thread.entries, true)) this.#parent.schedule();
      if (isWorking(child.status) || child.status === "needsYou") this.#show(child, "stopped", "Stopped");
    }
  }

  publish(): void {
    const { host, folder } = this.#parent;
    for (const child of this.#children.values()) {
      const { entries } = child.thread;
      if (!child.owed.waits(entries.length)) continue;
      child.owed.publish(host, child.threadId, entries);
      host.setCurrentStep(child.threadId, currentStepOf(entries, folder(), isWorking(child.status)));
    }
  }

  save(now: number): void {
    const { host } = this.#parent;
    for (const child of this.#children.values()) {
      if (child.owed.save(host, child.threadId, child.thread.entries)) host.db.touchActivity(child.threadId, now);
    }
  }
}
