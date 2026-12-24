import type { CacheUsage } from "@/protocol/CacheUsage";
import type { Command } from "@/protocol/Command";
import type { ConfigOption } from "@/protocol/ConfigOption";
import type { Entry } from "@/protocol/Entry";
import type { PlanItem } from "@/protocol/PlanItem";
import type { ToolCall } from "@/protocol/ToolCall";
import type { TurnUsage } from "@/protocol/TurnUsage";

import { at, count, isObject, list, text } from "../../base/json.ts";
import { usageLimitMessage } from "../limits/message.ts";
import { adapterStarted, newCall, notice, subagentNotice, transcriptOf } from "./entry.ts";
import { beforeHiddenTail, typedPart } from "./prompt.ts";
import { commandFolder, detailsOf, mergeTool, withDetails } from "./tool.ts";
import { addTurn, NO_CACHE_USAGE, parseTurnUsage } from "./usage.ts";

type Spoken = "User" | "Agent" | "Thought";

/** The text of an entry of this kind, or null for any other. */
function spoken(entry: Entry | undefined, kind: Spoken): string | null {
  return entry !== undefined && kind in entry ? (entry as Record<Spoken, string>)[kind] : null;
}

function say(kind: Spoken, words: string): Entry {
  return { [kind]: words } as Entry;
}

const wordsAt = (value: unknown, key: string): string => text(at(value, key)) ?? "";

/** The choices of a `select` config option. ACP lets an agent group them (`{group, name, options}`); m4code lists them
 * in order, without the groups. */
export function selectChoices(option: unknown): unknown[] {
  return list(at(option, "options")).flatMap((choice) => {
    const grouped = at(choice, "options");
    return Array.isArray(grouped) && at(choice, "value") === undefined ? grouped : [choice];
  });
}

/**
 * What a harness session has said so far, built from its ACP `session/update` notifications. Entries are replaced, never
 * changed in place, so anyone holding one keeps what they saw.
 */
export class Thread {
  entries: Entry[] = [];
  /** The agent's latest plan; each update replaces the whole list. */
  plan: PlanItem[] = [];
  commands: Command[] = [];
  title: string | null = null;
  /** The permission modes, as `[id, name]`, and the one in use. */
  modes: [string, string][] = [];
  mode: string | null = null;
  config: ConfigOption[] = [];
  /** Tokens of context in use, and how many fit. */
  context: [number, number] | null = null;
  /** Measured prompt-cache usage across turns in this view. */
  cacheUsage: CacheUsage = NO_CACHE_USAGE;

  /** Where each tool call is, for the entries before `#indexed`. A conversation can be thousands of calls long, and each
   * update names one. */
  readonly #toolIndex = new Map<string, number>();
  #indexed = 0;
  /** When each call still running was first heard of, for how long it took. */
  readonly #started = new Map<string, number>();
  /** The folder a running command named, for resolving the paths it prints. */
  readonly #folders = new Map<string, string>();
  /** The agent message being written, by its ACP `messageId`, and its entry. A message the user steers in while it
   * streams goes under it, and the rest of the message still joins the entry above. */
  #speaking: { id: string; at: number } | null = null;
  /** The `messageId` of the user message being replayed: another id starts another message, even right after it. */
  #hearing: string | null = null;
  /** Set once a replayed message reaches a hidden notice: the rest of that message belongs to the notice. */
  #suppressingTail = false;
  /** Several steers can be accepted before the first echo arrives. Each keeps what has not come back yet. */
  #echoes: string[] = [];

  /**
   * Take in one `session/update`'s `update` object, and say which entry changed first, if any did. Kinds this client
   * didn't ask for are skipped.
   */
  apply(update: unknown): number | null {
    const kind = wordsAt(update, "sessionUpdate");
    // The agent moved on, so the message it was writing has ended.
    if (kind === "user_message_chunk" || kind === "agent_thought_chunk" || kind === "tool_call") this.#speaking = null;
    if (kind !== "user_message_chunk") this.#suppressingTail = false;
    const words = wordsAt(at(update, "content"), "text");
    const id = wordsAt(update, "toolCallId");
    switch (kind) {
      case "user_message_chunk":
        return this.#userChunk(words, text(at(update, "messageId")));
      case "agent_message_chunk":
        return this.#agentChunk(words, text(at(update, "messageId")));
      case "agent_thought_chunk":
        return this.#append(words, "Thought");
      case "tool_call":
        // A repeated `tool_call` for an id it already sent updates that call, as the protocol allows.
        if (this.#toolAt(id) === null) this.#startTool(id, update);
        return this.#updateTool(id, update);
      case "tool_call_update":
        // An update can come before its call, as during a replay; one that names the call starts it.
        if (id !== "" && this.#toolAt(id) === null && wordsAt(update, "title") !== "") this.#startTool(id, update);
        return this.#updateTool(id, update);
      case "plan":
        this.plan = list(at(update, "entries")).map((item) => ({ text: wordsAt(item, "content"), status: wordsAt(item, "status") }));
        return null;
      case "available_commands_update":
        this.commands = list(at(update, "availableCommands")).map((command) => ({
          name: wordsAt(command, "name"),
          description: wordsAt(command, "description"),
        }));
        return null;
      case "current_mode_update":
        this.mode = text(at(update, "currentModeId"));
        return null;
      case "config_option_update":
        this.#setConfig(at(update, "configOptions"));
        return null;
      case "session_info_update":
        this.title = wordsAt(update, "title") || this.title;
        return null;
      case "usage_update": {
        const used = count(at(update, "used"));
        const size = count(at(update, "size"));
        if (used !== null && size !== null) this.context = [used, size];
        return null;
      }
      default:
        return null;
    }
  }

  /** Take in what `session/new` or `session/load` answered: the modes and the config options. */
  applySession(result: unknown): void {
    const modes = at(result, "modes");
    if (isObject(modes)) {
      this.modes = list(at(modes, "availableModes")).map((mode) => [wordsAt(mode, "id"), wordsAt(mode, "name")]);
      this.mode = text(at(modes, "currentModeId"));
    }
    const options = at(result, "configOptions");
    if (options !== undefined) this.#setConfig(options);
  }

  #setConfig(options: unknown): void {
    this.config = list(options).map((option) => ({
      id: wordsAt(option, "id"),
      name: wordsAt(option, "name"),
      category: wordsAt(option, "category"),
      current: wordsAt(option, "currentValue"),
      choices: selectChoices(option).map((choice): [string, string] => [wordsAt(choice, "value"), wordsAt(choice, "name")]),
    }));
    // Claude's adapter lists the permission mode among its options too; the mode cycle reads it from either.
    const mode = this.option("mode");
    if (mode === null) return;
    if (this.modes.length === 0) this.modes = mode.choices;
    this.mode = mode.current;
  }

  option(category: string): ConfigOption | null {
    return this.config.find((option) => option.category === category) ?? null;
  }

  /** Record token and cache usage from a completed turn's `usage` payload. */
  recordUsage(usage: unknown): TurnUsage | null {
    const turn = parseTurnUsage(usage);
    if (turn !== null) this.cacheUsage = addTurn(this.cacheUsage, turn);
    return turn;
  }

  /** Add something m4code says, and return where it went. The same words twice in a row are said once. */
  notice(words: string, error: boolean): number {
    const last = this.entries.at(-1);
    const same =
      last !== undefined &&
      "Notice" in last &&
      last.Notice.text === words &&
      last.Notice.error === error &&
      (last.Notice.event ?? null) === null &&
      (last.Notice.threadId ?? null) === null;
    if (!same) this.entries.push(notice(words, error));
    return this.entries.length - 1;
  }

  /** Add a line about a subagent, linked to its session. */
  subagentNotice(words: string, threadId: string): number {
    return this.entries.push(subagentNotice(words, threadId)) - 1;
  }

  /** The one line a completion review owns: added, then rewritten where it stands. */
  review(at: number | null, words: string, threadId: string | null, active: boolean): number {
    const entry: Entry = { Notice: { text: words, error: false, event: { kind: "Review", active }, threadId } };
    if (at === null) return this.entries.push(entry) - 1;
    this.entries[at] = entry;
    return at;
  }

  /** A replayed operation belonged to a process that no longer owns it. The entries it changed. */
  settleNotices(): readonly number[] {
    const settled: number[] = [];
    this.entries = this.entries.map((entry, index) => {
      if (!("Notice" in entry) || !entry.Notice.event?.active) return entry;
      settled.push(index);
      const words =
        entry.Notice.event.kind === "Compaction"
          ? "Context compaction failed: the session closed before it finished."
          : entry.Notice.event.kind === "Review"
            ? "Completion review is incomplete: the session closed before it finished."
            : "Handoff did not finish.";
      return { Notice: { ...entry.Notice, text: words, error: entry.Notice.event.kind !== "Review", event: { ...entry.Notice.event, active: false } } };
    });
    return settled;
  }

  /**
   * A turn whose last words are only the provider saying the usage limit was hit (Claude Code and Antigravity sometimes
   * end the turn normally with it as the answer, and Codex streams it before failing with a generic error): take that
   * answer back and return the limit message, so the turn fails as limited instead of looking finished.
   */
  takeLimitReply(): string | null {
    const words = spoken(this.entries.at(-1), "Agent");
    const message = words === null ? null : usageLimitMessage(words);
    if (message !== null) this.entries.pop();
    return message;
  }

  /** Add what the user sent, and return where it went. Agents don't echo a live prompt back. */
  sent(words: string): number | null {
    const shown = typedPart(words) ?? words;
    return shown === "" ? null : this.entries.push({ User: shown }) - 1;
  }

  /** Record that a harness adapter started, shown as the turn's first tool call. */
  harnessStarted(harnessName: string): number {
    return this.entries.push(adapterStarted(harnessName)) - 1;
  }

  /** Remember a prompt just sent, so if the agent echoes it back during this turn it is not added to the message. */
  expectEcho(words: string): void {
    if (words !== "") this.#echoes.push(words);
  }

  /** A message steered into the running turn: added like any sent message, and its echo is not added again. */
  steered(words: string): number | null {
    const at = this.sent(words);
    this.expectEcho(words);
    return at;
  }

  #consumeEcho(chunk: string): boolean {
    const take = (at: number, length: number): true => {
      const rest = (this.#echoes[at] ?? "").slice(length);
      this.#echoes.splice(at, 1, ...(rest === "" ? [] : [rest]));
      return true;
    };
    const exact = this.#echoes.findIndex((rest) => rest.startsWith(chunk));
    if (exact >= 0) return take(exact, chunk.length);
    // Some ACP agents join multi-block prompts with an extra or missing newline between blocks.
    const unbroken = (words: string) => words.replace(/^\n+/, "");
    const wanted = unbroken(chunk);
    if (wanted === "" || !chunk.startsWith("\n")) return false;
    const loose = this.#echoes.findIndex((rest) => rest.startsWith("\n") && unbroken(rest).startsWith(wanted));
    if (loose < 0) return false;
    const rest = this.#echoes[loose] ?? "";
    return take(loose, rest.length - unbroken(rest).length + wanted.length);
  }

  /** The turn ended: an echo that never came will not come now, and a later message must not be taken for it. */
  turnOver(): void {
    this.#echoes = [];
  }

  /** The tool call with this id. */
  tool(id: string): ToolCall | null {
    const entry = this.entries[this.#toolAt(id) ?? -1];
    return entry !== undefined && "Tool" in entry ? entry.Tool : null;
  }

  /** The folder a command said it runs in, while its call is live. */
  toolFolder(id: string): string | null {
    return this.#folders.get(id) ?? null;
  }

  #toolAt(id: string): number | null {
    if (this.#indexed > this.entries.length) this.#indexed = 0;
    for (; this.#indexed < this.entries.length; this.#indexed++) {
      const entry = this.entries[this.#indexed];
      if (entry !== undefined && "Tool" in entry) this.#toolIndex.set(entry.Tool.id, this.#indexed);
    }
    const isIt = (entry: Entry | undefined) => entry !== undefined && "Tool" in entry && entry.Tool.id === id;
    const known = this.#toolIndex.get(id);
    if (known !== undefined && isIt(this.entries[known])) return known;
    // History can be replaced directly; repair a stale or missing index on demand.
    const found = this.entries.findIndex(isIt);
    if (found < 0) return null;
    this.#toolIndex.set(id, found);
    return found;
  }

  #startTool(id: string, update: unknown): void {
    this.entries.push({ Tool: newCall(id) });
    // One first heard of when it is over was not timed.
    const status = wordsAt(update, "status");
    if (status !== "completed" && status !== "failed") this.#started.set(id, Date.now());
  }

  #updateTool(id: string, update: unknown): number | null {
    const at = this.#toolAt(id);
    const entry = at === null ? undefined : this.entries[at];
    if (at === null || entry === undefined || !("Tool" in entry)) return null;
    let call = mergeTool(entry.Tool, update);
    const started = this.#started.get(id);
    if (started !== undefined && (call.status === "Done" || call.status === "Failed")) {
      this.#started.delete(id);
      call = withDetails(call, { ...detailsOf(call), elapsed_ms: Date.now() - started });
    }
    const folder = commandFolder(call.kind, update);
    if (folder !== null) this.#folders.set(id, folder);
    this.entries[at] = { Tool: call };
    return at;
  }

  #userChunk(words: string, id: string | null): number | null {
    if (words !== "" && this.#consumeEcho(words)) {
      this.#hearing = id;
      this.#suppressingTail = false;
      return null;
    }
    const newMessage = id !== null && id !== this.#hearing;
    if (newMessage) this.#suppressingTail = false;
    this.#hearing = id;
    if (this.#suppressingTail) return null;
    const at = newMessage && words !== "" ? this.entries.push({ User: words }) - 1 : this.#append(words, "User");
    // A replayed hand-off or hidden notice arrives in pieces, so the whole message so far is checked each time.
    const last = spoken(this.entries.at(-1), "User");
    if (last === null) return at;
    let shown = typedPart(last) ?? last;
    if (shown !== "" || last === "") {
      const before = beforeHiddenTail(shown);
      if (before === null) {
        if (shown !== last) this.entries[this.entries.length - 1] = { User: shown };
        return at;
      }
      shown = before;
    }
    this.#suppressingTail = true;
    if (shown === "") {
      // An agent's own hand-off or a hidden notice alone: nothing the user typed.
      this.entries.pop();
      return null;
    }
    this.entries[this.entries.length - 1] = { User: shown };
    return at;
  }

  /**
   * Add to the agent's message. With a `messageId`, a new id starts a new message even right after another, and the
   * message it names keeps growing in its own entry when a steered message was put under it.
   */
  #agentChunk(chunk: string, id: string | null): number | null {
    if (chunk === "") return null;
    if (id === null) {
      this.#speaking = null;
      return this.#append(chunk, "Agent");
    }
    const speaking = this.#speaking;
    if (speaking?.id === id) {
      const words = spoken(this.entries[speaking.at], "Agent");
      if (words !== null) {
        this.entries[speaking.at] = { Agent: words + chunk };
        return speaking.at;
      }
    }
    const at = this.entries.push({ Agent: chunk }) - 1;
    this.#speaking = { id, at };
    return at;
  }

  /** Add a chunk to the last entry when it is of the same kind, or start a new one. */
  #append(chunk: string, kind: Spoken): number | null {
    if (chunk === "") return null;
    const words = spoken(this.entries.at(-1), kind);
    if (words === null) return this.entries.push(say(kind, chunk)) - 1;
    this.entries[this.entries.length - 1] = say(kind, words + chunk);
    return this.entries.length - 1;
  }

  /** The conversation as plain text, newest last. */
  transcript(last: number): string {
    return transcriptOf(this.entries, 0, last);
  }
}
