/**
 * The composer's decisions, kept out of the component: what a keypress means, which slash or `@` trigger the
 * caret sits in, how the menus read, and where drafts live. Everything here is render-free so it can be tested.
 */
import type { Command } from "@/protocol/Command";
import type { ThreadStatus } from "@/protocol/ThreadStatus";

/**
 * Whether the box treats the session as busy. A pending approval reads as `needsYou`, not `working`, yet the turn
 * is still holding the session: Enter has to queue rather than send, and Stop and steer have to stay reachable.
 */
export function isBusy(status: ThreadStatus | null | undefined): boolean {
  return status === "working" || status === "starting" || status === "needsYou";
}

/** What a keypress in the composer should do. */
export type KeyIntent = "send" | "queue" | "steer" | "newline" | "menu" | "none";

export interface KeyPress {
  key: string;
  shiftKey: boolean;
  /** Command on macOS, Control elsewhere. */
  modKey: boolean;
  /** The thread is mid-turn: Enter queues behind the running turn and Mod+Enter steers into it. */
  working: boolean;
  /** An input method is composing, so Enter belongs to the IME. */
  composing: boolean;
  /** The slash or mention menu owns Enter, Tab and the arrows while it is open. */
  menu: boolean;
}

const MENU_KEYS = ["ArrowDown", "ArrowUp", "Tab", "Escape"];

/**
 * Enter sends, Shift+Enter breaks the line, and while the agent works Enter queues the text while Mod+Enter
 * steers it into the running turn.
 */
export function resolveKeyIntent(press: KeyPress): KeyIntent {
  if (press.composing) return "none";
  if (press.menu && MENU_KEYS.includes(press.key)) return "menu";
  if (press.key !== "Enter") return "none";
  if (press.menu) return "menu";
  if (press.shiftKey) return "newline";
  if (!press.working) return "send";
  return press.modKey ? "steer" : "queue";
}

/** `⌘` on a Mac, `Ctrl` elsewhere; the hint under the box names the steering chord. */
export function modifierLabel(agent: string): string {
  return /Mac|iPhone|iPad/.test(agent) ? "⌘" : "Ctrl";
}

export type TriggerKind = "slash" | "mention";

/** An open menu's token in the draft: where it starts, where the caret is, and what has been typed after it. */
export interface Trigger {
  kind: TriggerKind;
  query: string;
  start: number;
  end: number;
}

/** A mention starts a word, so the character before `@` has to be one of these (or nothing at all). */
const MENTION_BOUNDARY = /[\s([{,"'`]/;

/** Agent commands and `@` paths only make sense where they are typed: `/` opens the menu at the message start. */
export function detectTrigger(text: string, caret: number): Trigger | null {
  const before = text.slice(0, caret);
  if (before.startsWith("/")) {
    const match = /^\/(\S*)$/.exec(before);
    return match ? { kind: "slash", query: match[1], start: 0, end: caret } : null;
  }
  const at = before.lastIndexOf("@");
  if (at === -1) return null;
  const query = before.slice(at + 1);
  if (/\s/.test(query)) return null;
  const previous = at === 0 ? "" : before[at - 1];
  if (previous && !MENTION_BOUNDARY.test(previous)) return null;
  return { kind: "mention", query, start: at, end: caret };
}

/** Swaps the trigger token for what the menu picked, and puts the caret after it. */
export function replaceTrigger(
  text: string,
  trigger: Trigger,
  insert: string,
): { text: string; caret: number } {
  const head = text.slice(0, trigger.start) + insert;
  return { text: head + text.slice(trigger.end), caret: head.length };
}

/** One row of the slash or mention menu. */
export interface MenuRow {
  /** Stable across a query change, so the highlight survives re-filtering. */
  key: string;
  title: string;
  subtitle: string;
  /** What replaces the trigger when the row is picked. */
  insert: string;
}

const MENU_LIMIT = 20;

function ranked<T>(items: T[], query: string, value: (item: T) => string): T[] {
  const needle = query.toLowerCase();
  if (!needle) return items.slice(0, MENU_LIMIT);
  const starts: T[] = [];
  const contains: T[] = [];
  for (const item of items) {
    const haystack = value(item).toLowerCase();
    if (haystack.startsWith(needle)) starts.push(item);
    else if (haystack.includes(needle)) contains.push(item);
  }
  return [...starts, ...contains].slice(0, MENU_LIMIT);
}

/** The agent's slash commands for the typed query. */
export function slashRows(commands: Command[], query: string): MenuRow[] {
  return ranked(commands, query, (command) => command.name).map((command) => ({
    key: `slash:${command.name}`,
    title: `/${command.name}`,
    subtitle: command.description,
    insert: `/${command.name} `,
  }));
}

/** Paths under the project root for the typed `@` query, shortest first so the nearest files win ties. */
export function mentionRows(paths: string[], query: string): MenuRow[] {
  const matches = ranked(paths, query, (path) => path);
  return matches
    .slice()
    .sort((left, right) => left.length - right.length || left.localeCompare(right))
    .map((path) => {
      const cut = path.lastIndexOf("/");
      return {
        key: `mention:${path}`,
        title: cut === -1 ? path : path.slice(cut + 1),
        subtitle: cut === -1 ? "" : path.slice(0, cut),
        insert: `@${path} `,
      };
    });
}

/** Wraps menu navigation around the ends, so ArrowDown past the last row lands on the first. */
export function stepIndex(index: number, delta: number, length: number): number {
  if (length <= 0) return 0;
  return (((index + delta) % length) + length) % length;
}

/** Keeps the highlight inside a list that just got shorter. */
export function clampIndex(index: number, length: number): number {
  if (length <= 0) return 0;
  return Math.min(Math.max(index, 0), length - 1);
}

export function hasSendableContent(text: string, attachmentCount: number): boolean {
  return text.trim().length > 0 || attachmentCount > 0;
}

/** The slice of `localStorage` drafts use, so tests can hand in a fake. */
export interface DraftStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

const DRAFT_PREFIX = "m4code.composer.draft.";

/** One draft per session, plus one for the composer that starts a new session. */
export function draftKey(threadId: string | null): string {
  return `${DRAFT_PREFIX}${threadId ?? "new"}`;
}

/** The browser's storage, or null when it is blocked (private windows, storage disabled). */
export function localDrafts(): DraftStorage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function readDraft(storage: DraftStorage | null, threadId: string | null): string {
  if (!storage) return "";
  try {
    return storage.getItem(draftKey(threadId)) ?? "";
  } catch {
    return "";
  }
}

/** Stores the draft, or forgets it once the box is empty so a stale key never outlives the text. */
export function writeDraft(storage: DraftStorage | null, threadId: string | null, text: string): void {
  if (!storage) return;
  try {
    if (text.trim()) storage.setItem(draftKey(threadId), text);
    else storage.removeItem(draftKey(threadId));
  } catch {
    // A full or blocked storage must not break typing.
  }
}
