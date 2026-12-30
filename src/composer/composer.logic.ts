/**
 * The composer's decisions, kept out of the component: what a keypress means, which slash or `@` trigger the
 * caret sits in, how the menus read, and where drafts live. Everything here is render-free so it can be tested.
 */
import type { Command } from "@/protocol/Command";
import type { Harness } from "@/protocol/Harness";
import type { HarnessInfo } from "@/protocol/HarnessInfo";
import type { ThreadStatus } from "@/protocol/ThreadStatus";
import type { FollowUp } from "@/settings/settings.logic";

/**
 * Whether the box treats the session as busy. A pending approval reads as `needsYou`, not `working`, yet the turn
 * is still holding the session: Enter has to queue rather than send, and Stop and steer have to stay reachable.
 */
export function isBusy(status: ThreadStatus | null | undefined): boolean {
  return status === "working" || status === "starting" || status === "needsYou";
}

/** What a keypress in the composer should do. */
type KeyIntent = "send" | "queue" | "steer" | "newline" | "menu" | "none";

interface KeyPress {
  key: string;
  shiftKey: boolean;
  /** Command on macOS, Control elsewhere. */
  modKey: boolean;
  /** The thread is mid-turn: Enter uses `followUp` and Mod+Enter does the opposite. */
  working: boolean;
  /** Default follow-up action while a turn is running (defaults to `"queue"`). */
  followUp?: FollowUp;
  /** Slash commands always queue while a turn runs so they never replace the agent's task. */
  isSlash?: boolean;
  /** False for harnesses whose adapter declares `queueOnly` steering. */
  canSteer?: boolean;
  /** An input method is composing, so Enter belongs to the IME. */
  composing: boolean;
  /** The slash or mention menu owns Enter, Tab and the arrows while it is open. */
  menu: boolean;
  /** On mobile viewports there is no Shift+Enter, so bare Enter inserts a newline instead of sending. */
  enterNewline?: boolean;
}

const MENU_KEYS = ["ArrowDown", "ArrowUp", "Tab", "Escape"];

/**
 * Enter sends, Shift+Enter breaks the line, and while the agent works Enter follows `followUp` while Mod+Enter
 * does the opposite (slash commands and `queueOnly` harnesses always queue).
 */
export function resolveKeyIntent(press: KeyPress): KeyIntent {
  if (press.composing) return "none";
  if (press.menu && MENU_KEYS.includes(press.key)) {
    // Ctrl+Tab / Mod+Tab cycles sessions on desktop instead of accepting a suggestion.
    if (press.key === "Tab" && press.modKey) return "none";
    return "menu";
  }
  if (press.key !== "Enter") return "none";
  if (press.menu) return "menu";
  if (press.shiftKey) return "newline";
  if (press.enterNewline && !press.modKey) return "newline";
  if (!press.working) return "send";
  if (press.isSlash || press.canSteer === false) return "queue";
  const primary = press.followUp ?? "queue";
  if (!press.modKey || press.enterNewline) return primary;
  return primary === "steer" ? "queue" : "steer";
}

/** `⌘` on a Mac, `Ctrl` elsewhere; the hint under the box names the steering chord. */
export function modifierLabel(agent: string): string {
  return /Mac|iPhone|iPad/.test(agent) ? "⌘" : "Ctrl";
}

export type TriggerKind = "slash" | "mention";

/** An open menu's token in the draft: where it starts, and what has been typed after it. */
interface Trigger {
  kind: TriggerKind;
  query: string;
  start: number;
}

/** A mention starts a word, so the character before `@` has to be one of these (or nothing at all). */
const MENTION_BOUNDARY = /[\s([{,"'`]/;

const MENTION_LIMIT = 80;

/** The trigger the text before the caret ends in: `/` opens its menu only where the text starts. */
export function detectTrigger(before: string): Trigger | null {
  if (before.startsWith("/")) return /\s/.test(before) ? null : { kind: "slash", query: before.slice(1), start: 0 };
  const at = before.lastIndexOf("@");
  if (at === -1) return null;
  const query = before.slice(at + 1);
  // A mention may run over spaces, since session titles do, but not start with one, cross a chip, or become prose.
  if (/^\s|[\n\uFFFC]/.test(query) || (/\s/.test(query) && query.length > MENTION_LIMIT) || (at > 0 && !MENTION_BOUNDARY.test(before[at - 1]!))) return null;
  return { kind: "mention", query, start: at };
}

/**
 * What a menu row puts in the message: plain text (a slash command), or one of the inline references the editor
 * draws as a chip and sends as text the agent can follow.
 */
export type MenuInsert =
  | { kind: "text"; text: string }
  | { kind: "file"; path: string; line: number | null; endLine: number | null }
  | { kind: "symbol"; path: string; line: number; name: string; symbolKind: string }
  | { kind: "session"; id: string; title: string; device: string | null };

/** One row of the slash or mention menu. */
export interface MenuRow {
  /** Stable across a query change, so the highlight survives re-filtering. */
  key: string;
  title: string;
  subtitle: string;
  insert: MenuInsert;
}

const MENU_LIMIT = 20;

function ranked<T>(items: T[], query: string, value: (item: T) => string): T[] {
  const needle = query.toLowerCase();
  const found = items.map((item) => ({ item, at: value(item).toLowerCase().indexOf(needle) })).filter(({ at }) => at !== -1);
  return [...found.filter(({ at }) => at === 0), ...found.filter(({ at }) => at > 0)].slice(0, MENU_LIMIT).map(({ item }) => item);
}

/** Whether `path` holds the letters of `query` in order, which is how the host finds files. */
function matchesLoosely(path: string, query: string): boolean {
  const letters = path.toLowerCase();
  let at = 0;
  for (const letter of query.toLowerCase()) {
    at = letters.indexOf(letter, at) + 1;
    if (at === 0) return false;
  }
  return true;
}

/**
 * The slash commands a box offers: its session's own once the agent has said what it has, and until then (a new
 * session, or one whose agent is still starting) what the harness's last session advertised.
 */
export function commandsFor(
  session: Command[] | undefined,
  harnesses: ReadonlyArray<Pick<HarnessInfo, "harness" | "commands">>,
  harness: Harness | null,
): Command[] {
  if (session !== undefined && session.length > 0) return session;
  return harnesses.find((info) => info.harness === harness)?.commands ?? session ?? [];
}

/** The agent's slash commands for the typed query. */
export function slashRows(commands: Command[], query: string): MenuRow[] {
  return ranked(commands, query, (command) => command.name).map((command) => ({
    key: `slash:${command.name}`,
    title: `/${command.name}`,
    subtitle: command.description,
    insert: { kind: "text", text: `/${command.name} ` },
  }));
}

/**
 * What an `@` query asks for: `@#parse` a symbol by name; `@src/main.rs:12` or `@src/main.rs:12-30` a file at a line
 * or a range; anything else a file or a session by name.
 */
type MentionQuery =
  | { kind: "symbol"; name: string }
  | { kind: "path"; path: string; line: number | null; endLine: number | null };

export function parseMention(query: string): MentionQuery {
  if (query.startsWith("#")) return { kind: "symbol", name: query.slice(1) };
  const lines = /^(.*?):(\d+)(?:-(\d+))?$/.exec(query);
  if (lines === null) return { kind: "path", path: query, line: null, endLine: null };
  const line = Number(lines[2]);
  const end = lines[3] === undefined ? null : Number(lines[3]);
  return { kind: "path", path: lines[1], line, endLine: end !== null && end > line ? end : null };
}

/** `12`, or `12-30` for a range: how a line reference reads in a chip and in the message. */
export function lineLabel(line: number | null, endLine: number | null): string {
  if (line === null) return "";
  return endLine === null ? `${line}` : `${line}-${endLine}`;
}

/** A session the `@` menu can name: the fields it searches and shows. */
export interface MentionSession {
  id: string;
  title: string;
  project: string;
  /** The computer it is on, when that is not the one the message goes to. */
  device: string | null;
  lastActivity: number;
  /** Started by another session rather than by the user. */
  subagent: boolean;
}

const SESSION_ROWS = 5;

/**
 * The `@` menu: symbols for `@#name`, otherwise the sessions whose title, project or device holds every typed word
 * (the user's own before subagents, and the latest first, whichever computer they are on), and then the files the host
 * found (nearest first, each at the typed line or range). Sessions come first because they are known at once: files
 * arrive later, and must not move a row the user is about to pick. Once there is a space, only a path holding the text
 * as typed still counts, so a sentence written after a file's name does not keep matching it.
 */
export function mentionRows({
  query,
  paths,
  symbols,
  sessions,
}: {
  query: string;
  paths: string[];
  symbols: { name: string; kind: string; path: string; line: number }[];
  sessions: MentionSession[];
}): MenuRow[] {
  const parsed = parseMention(query);
  const spaced = /\s/.test(query);
  if (parsed.kind === "symbol") {
    if (spaced) return [];
    return ranked(symbols, parsed.name.trim(), (symbol) => symbol.name).map((symbol) => ({
      key: `symbol:${symbol.path}:${symbol.line}:${symbol.name}`,
      title: symbol.name,
      subtitle: `${symbol.kind} · ${symbol.path}:${symbol.line}`,
      insert: { kind: "symbol", path: symbol.path, line: symbol.line, name: symbol.name, symbolKind: symbol.kind },
    }));
  }
  const at = lineLabel(parsed.line, parsed.endLine);
  const exact = ranked(paths, parsed.path, (path) => path).sort((left, right) => left.length - right.length || left.localeCompare(right));
  // The host's loose matches follow, in its own order.
  const loose = spaced ? [] : paths.filter((path) => !exact.includes(path) && matchesLoosely(path, parsed.path));
  const files: MenuRow[] = [...exact, ...loose]
    .slice(0, MENU_LIMIT)
    .map((path) => {
      const cut = path.lastIndexOf("/");
      const name = cut === -1 ? path : path.slice(cut + 1);
      return {
        key: `file:${path}`,
        title: at === "" ? name : `${name}:${at}`,
        subtitle: cut === -1 ? "" : path.slice(0, cut),
        insert: { kind: "file", path, line: parsed.line, endLine: parsed.endLine },
      };
    });
  const latest = sessions.slice().sort((a, b) => b.lastActivity - a.lastActivity);
  const needle = parsed.path.trim().toLowerCase();
  const words = needle.split(/\s+/);
  const haystack = (session: MentionSession) => `${session.title} ${session.project} ${session.device ?? ""}`.toLowerCase();
  const matching = (subagent: boolean) => {
    const found = latest.filter((session) => session.subagent === subagent && words.every((word) => haystack(session).includes(word)));
    return [...found.filter((s) => haystack(s).startsWith(needle)), ...found.filter((s) => !haystack(s).startsWith(needle))];
  };
  // A line range names a file, never a session.
  const named = at === "" ? [...matching(false), ...matching(true)] : [];
  const sessionRows: MenuRow[] = named.slice(0, SESSION_ROWS).map((session) => ({
    key: `session:${session.id}`,
    title: session.title,
    subtitle: [session.project, session.device].filter(Boolean).join(" · "),
    insert: { kind: "session", id: session.id, title: session.title, device: session.device },
  }));
  return [...sessionRows, ...files];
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

/**
 * Carries a draft over to another session id, for when the conversation continues as a new session (on another
 * device, say): the text belongs to the conversation, not to the id it was typed under.
 */
export function moveDraft(storage: DraftStorage | null, from: string, to: string): void {
  if (!storage || from === to) return;
  const text = readDraft(storage, from);
  if (!text.trim()) return;
  writeDraft(storage, to, text);
  writeDraft(storage, from, "");
}
