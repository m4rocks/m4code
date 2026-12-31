import { create } from "zustand";

import type { Harness } from "@/protocol/Harness";
import type { Entry } from "@/protocol/Entry";
import type { QueuedMessage } from "@/protocol/QueuedMessage";

import type { OutboxRow } from "./sendOutbox";

/**
 * Messages the user sent that the host has not shown yet, drawn at the end of the conversation the moment they are
 * sent, as t3code draws its optimistic messages. The host adds a message to the conversation only once its session
 * takes it, which for a session whose agent is still starting can be seconds away; until then the timeline would show
 * nothing at all. A pending message gives way to the host's own entry, or to its place in the queue (which the queue
 * dock shows), as soon as either arrives, and goes away if the host refuses it.
 *
 * A new session's first message is kept under a provisional key from the moment Enter is pressed: Home draws it in a
 * session view that is starting, before `threads.create` has answered. `land` hands it to the session the host made,
 * the same way, so it is one bubble throughout.
 */

export interface PendingSend {
  id: string;
  threadId: string;
  text: string;
  /** How many entries the conversation had when it was sent: the host's entry for it comes at or after this. */
  after: number;
  at: number;
  origin?: QueuedMessage["origin"];
  /** The queued message the host made of it, once seen waiting there for the agent to read. */
  queuedId?: string;
  /** Stable idempotency key for sends persisted in the durable offline outbox. */
  commandId?: string;
  /** Host the durable send targets, for offline status labels and retries. */
  hostId?: string;
  /** True while this send is still persisted locally in the offline outbox awaiting host acceptance. */
  durable?: boolean;
  /** Last transient error observed while waiting to flush to the host. */
  failed?: string | null;
}

/** A new session being started from Home, before the host has made its thread. */
export interface StartingSession {
  /** The key its first message is held under in `byThread`. */
  key: string;
  harness: Harness;
  /** The agent's display name, for the "Starting …" line, as the session will name it. */
  name: string;
  commandId?: string;
  hostId?: string;
  durable?: boolean;
}

interface PendingSends {
  byThread: Record<string, PendingSend[]>;
  /** The new session Home is starting right now, if any. */
  starting: StartingSession | null;
  add: (send: Omit<PendingSend, "id" | "at">) => string;
  /** Draws a new session's first message at once, under a provisional key, and shows its starting view. */
  begin: (send: {
    text: string;
    after: number;
    harness: Harness;
    name: string;
    commandId?: string;
    hostId?: string;
    durable?: boolean;
  }) => string;
  /** Restores persisted offline outbox rows into optimistic bubbles / Home starting view on app boot. */
  hydrate: (rows: ReadonlyArray<OutboxRow>) => void;
  /** Marks a durable outbox send as accepted by the host so normal entry/queue settlement can take over. `after` moves a hydrated send past the entries the conversation held when it was accepted, so it cannot settle against an identical older message. */
  markDispatched: (commandId: string, after?: number) => void;
  /** Updates the last transient error on a durable outbox send. */
  markError: (commandId: string, error: string | null) => void;
  /** Removes a durable outbox send (on cancel or definitive host refusal). */
  removeByCommandId: (commandId: string) => void;
  /** Hands a starting session's messages to the thread the host made; a finished start leaves Home. */
  land: (key: string, threadId: string) => void;
  /** Drops a refused start's bubble, and its starting view if it still owns Home. */
  abandon: (key: string) => void;
  /** Returns Home to a blank new session, keeping a create already on its way. */
  leaveStart: () => void;
  remove: (threadId: string, ids: string[]) => void;
  /** Notes which queued message each send became. */
  wait: (threadId: string, queuedIds: ReadonlyMap<string, string>) => void;
}

let counter = 0;
const nextId = (kind: string) => `${kind}-${Date.now()}-${++counter}`;

export const usePendingSends = create<PendingSends>((set) => ({
  byThread: {},
  starting: null,
  add: (send) => {
    const id = nextId("pending");
    set((state) => ({
      byThread: {
        ...state.byThread,
        [send.threadId]: [...(state.byThread[send.threadId] ?? []), { ...send, id, at: Date.now() }],
      },
    }));
    return id;
  },
  begin: ({ text, after, harness, name, commandId, hostId, durable }) => {
    const key = nextId("starting");
    const id = nextId("pending");
    const send: PendingSend = { id, threadId: key, text, after, at: Date.now(), commandId, hostId, durable };
    set((state) => ({
      byThread: { ...state.byThread, [key]: [...(state.byThread[key] ?? []), send] },
      starting: { key, harness, name, commandId, hostId, durable },
    }));
    return key;
  },
  hydrate: (rows) =>
    set((state) => {
      if (rows.length === 0) return state;
      const seen = new Set<string>();
      for (const list of Object.values(state.byThread)) {
        for (const send of list) if (send.commandId) seen.add(send.commandId);
      }
      const byThread = { ...state.byThread };
      let starting = state.starting;
      let changed = false;
      for (const row of rows) {
        if (seen.has(row.commandId)) continue;
        seen.add(row.commandId);
        if (row.method === "message.send" && row.threadId !== null) {
          const text = typeof row.params.text === "string" ? row.params.text : "";
          const send: PendingSend = {
            id: nextId("pending"),
            threadId: row.threadId,
            text,
            after: 0,
            at: row.createdAt,
            commandId: row.commandId,
            hostId: row.hostId,
            durable: true,
            failed: row.lastError,
          };
          byThread[row.threadId] = [...(byThread[row.threadId] ?? []), send];
          changed = true;
        } else if (row.method === "threads.create" && row.provisionalKey !== null) {
          const text = typeof row.params.prompt === "string" ? row.params.prompt : "";
          const key = row.provisionalKey;
          const send: PendingSend = {
            id: nextId("pending"),
            threadId: key,
            text,
            after: 0,
            at: row.createdAt,
            commandId: row.commandId,
            hostId: row.hostId,
            durable: true,
            failed: row.lastError,
          };
          byThread[key] = [...(byThread[key] ?? []), send];
          if (starting === null && row.harness && row.agentName) {
            starting = {
              key,
              harness: row.harness,
              name: row.agentName,
              commandId: row.commandId,
              hostId: row.hostId,
              durable: true,
            };
          }
          changed = true;
        }
      }
      return changed ? { byThread, starting } : state;
    }),
  markDispatched: (commandId, after) =>
    set((state) => {
      let changed = false;
      const byThread: Record<string, PendingSend[]> = {};
      for (const [threadId, list] of Object.entries(state.byThread)) {
        const next = list.map((send) => {
          if (send.commandId !== commandId || !send.durable) return send;
          changed = true;
          return { ...send, durable: false, failed: null, ...(after === undefined ? {} : { after: Math.max(send.after, after) }) };
        });
        byThread[threadId] = next;
      }
      const starting =
        state.starting?.commandId === commandId && state.starting.durable
          ? ((changed = true), { ...state.starting, durable: false })
          : state.starting;
      return changed ? { byThread, starting } : state;
    }),
  markError: (commandId, error) =>
    set((state) => {
      let changed = false;
      const byThread: Record<string, PendingSend[]> = {};
      for (const [threadId, list] of Object.entries(state.byThread)) {
        const next = list.map((send) => {
          if (send.commandId !== commandId || send.failed === error) return send;
          changed = true;
          return { ...send, failed: error };
        });
        byThread[threadId] = next;
      }
      return changed ? { byThread } : state;
    }),
  removeByCommandId: (commandId) =>
    set((state) => {
      let changed = false;
      const byThread: Record<string, PendingSend[]> = {};
      for (const [threadId, list] of Object.entries(state.byThread)) {
        const left = list.filter((send) => send.commandId !== commandId);
        if (left.length !== list.length) changed = true;
        if (left.length > 0) byThread[threadId] = left;
      }
      const starting = state.starting?.commandId === commandId ? ((changed = true), null) : state.starting;
      return changed ? { byThread, starting } : state;
    }),
  land: (key, threadId) =>
    set((state) => {
      const moved = state.byThread[key] ?? [];
      const byThread = { ...state.byThread };
      delete byThread[key];
      if (moved.length > 0) {
        byThread[threadId] = [...(byThread[threadId] ?? []), ...moved.map((send) => ({ ...send, threadId }))];
      }
      const starting = state.starting?.key === key ? null : state.starting;
      return { byThread, starting };
    }),
  abandon: (key) =>
    set((state) => {
      const byThread = { ...state.byThread };
      delete byThread[key];
      return { byThread, starting: state.starting?.key === key ? null : state.starting };
    }),
  leaveStart: () => set((state) => (state.starting === null ? state : { starting: null })),
  remove: (threadId, ids) =>
    set((state) => {
      const list = state.byThread[threadId];
      if (list === undefined) return state;
      const left = list.filter((send) => !ids.includes(send.id));
      if (left.length === list.length) return state;
      const byThread = { ...state.byThread };
      if (left.length === 0) delete byThread[threadId];
      else byThread[threadId] = left;
      return { byThread };
    }),
  wait: (threadId, queuedIds) =>
    set((state) => {
      const list = state.byThread[threadId];
      if (list === undefined || !list.some((send) => queuedIds.has(send.id) && send.queuedId === undefined)) return state;
      return {
        byThread: { ...state.byThread, [threadId]: list.map((send) => ({ ...send, queuedId: queuedIds.get(send.id) ?? send.queuedId })) },
      };
    }),
}));

const EMPTY: PendingSend[] = [];

export function pendingFor(threadId: string): (state: PendingSends) => PendingSend[] {
  return (state) => state.byThread[threadId] ?? EMPTY;
}

/** Where the host has a pending message: its entry's index, or `queue` once the queue dock shows it (or it is gone). */
export type Landed = number | "queue";

/**
 * Which pending messages the host has caught up with, and where: each is matched to its own user entry at or after where
 * it was sent, in order, or to a queued message with the same words. One whose words the host stored differently (an
 * agent that rewrote the echo of a mention, say) is matched, oldest first, to a user entry that came after it and that no
 * pending message claimed by its words, so it never stays beside the host's copy. The rest are still the host's to
 * show, `waiting` among them: those the host holds until the agent reads them (`isInline`), by the queued message's id.
 * They stay on screen as they are, and one that then leaves the queue with no entry was dropped. `isTaken` says that an
 * entry is known to be another send, since the same words can be sent twice.
 */
export function settledSends(
  pending: ReadonlyArray<PendingSend>,
  entries: ReadonlyArray<Entry>,
  queued: ReadonlyArray<QueuedMessage>,
  isInline: (message: QueuedMessage) => boolean = () => false,
  isTaken: (at: number, send: PendingSend) => boolean = () => false,
): { settled: Map<string, Landed>; waiting: Map<string, string> } {
  const settled = new Map<string, Landed>();
  const waiting = new Map<string, string>();
  const used = new Set<number>();
  const left = [...queued];
  const claim = (send: PendingSend, matches: (text: string) => boolean): boolean => {
    for (let at = send.after; at < entries.length; at += 1) {
      const entry = entries[at]!;
      if (used.has(at) || isTaken(at, send) || !("User" in entry) || !matches(entry.User.trim())) continue;
      used.add(at);
      settled.set(send.id, at);
      return true;
    }
    return false;
  };
  for (const send of pending) {
    // A send still waiting in the durable offline outbox has not reached the host yet; never settle it against
    // an older entry with identical text.
    if (send.durable) continue;
    const text = send.text.trim();
    if (claim(send, (said) => said === text)) continue;
    const at = left.findIndex((message) => message.text.trim() === text);
    const [message] = at === -1 ? [] : left.splice(at, 1);
    if (message !== undefined && isInline(message)) waiting.set(send.id, message.id);
    else if (message !== undefined) settled.set(send.id, "queue");
  }
  for (const send of pending) {
    if (send.durable) continue;
    if (settled.has(send.id) || waiting.has(send.id) || claim(send, () => true)) continue;
    if (send.queuedId !== undefined) settled.set(send.id, "queue");
  }
  return { settled, waiting };
}

/**
 * Where a durable outbox row's entry can first land, captured right before the RPC goes out.
 * On the first attempt (`attempts === 0`) the host has never seen this `commandId`, so every entry already in the
 * conversation predates it. On a retry (`attempts > 0`) an earlier attempt may already have landed before the socket
 * dropped, so stop before any entry that could be that earlier attempt (no timestamp yet, or stamped at or after the
 * row was created).
 */
export function preSendAfter(
  row: Pick<OutboxRow, "threadId" | "attempts" | "createdAt">,
  entries: ReadonlyArray<Entry> | undefined,
  entryTimestamps?: ReadonlyArray<number | null> | null,
): number | undefined {
  if (row.threadId === null || entries === undefined) return 0;
  if (row.attempts === 0) return entries.length;
  if (!entryTimestamps) return undefined;
  let after = 0;
  while (after < entries.length) {
    const stamp = entryTimestamps[after];
    if (stamp == null || stamp >= row.createdAt) break;
    after += 1;
  }
  return after;
}

/** What this client knows about the user entries it saw arrive. `stamp` tells an entry from a later one at its index. */
export interface Delivered {
  /** The React key each entry's row goes by, when its bubble was on screen before the entry was. `owner` is the pending send id that claimed the entry. */
  keys: ReadonlyMap<number, { key: string; stamp: number | null; owner?: string }>;
  /** The queued message each entry was. */
  queue: ReadonlyMap<number, { id: string; stamp: number | null }>;
  /** The queue as last seen: a message gone from it since is the likeliest to be an entry that is new. */
  seen: ReadonlyArray<QueuedMessage>;
}

export const NOTHING_DELIVERED: Delivered = { keys: new Map(), queue: new Map(), seen: [] };

/**
 * Follows each message from the bubble drawn as it was sent, through the queue, to the host's entry for it, so it shows
 * once at every moment and as one bubble throughout. `inline` are the held steers no pending send of this client stands
 * for: sent from another device, or before the conversation was opened here. `next` is `delivered` itself when nothing
 * new was learned.
 */
export function deliverSends({ pending, entries, entryTimestamps, queued, delivered, isInline }: {
  pending: ReadonlyArray<PendingSend>;
  entries: ReadonlyArray<Entry>;
  entryTimestamps: ReadonlyArray<number | null> | null | undefined;
  queued: ReadonlyArray<QueuedMessage>;
  delivered: Delivered;
  isInline: (message: QueuedMessage) => boolean;
}): { settled: Map<string, Landed>; waiting: Map<string, string>; inline: QueuedMessage[]; next: Delivered } {
  // Nothing of ours is in flight and nothing was last seen queued: there is nothing new to learn, so the
  // delivered state (and every reference downstream of it) stands exactly as it was. A `seen` queue still
  // unlearned is the one exception: its messages may land as entries on this very call.
  if (pending.length === 0 && queued.length === 0 && delivered.seen.length === 0) {
    return { settled: new Map(), waiting: new Map(), inline: [], next: delivered };
  }
  const stampOf = (at: number) => entryTimestamps?.[at] ?? null;
  // User entries by their trimmed words, built once: each queued message then only looks at entries that could
  // be its own, instead of rescanning the whole conversation.
  const userEntriesByText = new Map<string, number[]>();
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]!;
    if (!("User" in entry)) continue;
    const text = entry.User.trim();
    const at = userEntriesByText.get(text);
    if (at === undefined) userEntriesByText.set(text, [index]);
    else at.push(index);
  }
  // A message joins the conversation a moment before it leaves the queue, or in the same breath.
  const queue = new Map([...delivered.queue].filter(([at, known]) => known.stamp === stampOf(at)));
  const placed = new Set([...queue.values()].map((known) => known.id));
  for (const message of new Map([...delivered.seen, ...queued].map((message) => [message.id, message])).values()) {
    if (placed.has(message.id)) continue;
    const candidates = userEntriesByText.get(message.text.trim());
    const at = candidates?.find((index) => !queue.has(index) && (stampOf(index) ?? 0) >= message.createdAt);
    if (at === undefined) continue;
    queue.set(at, { id: message.id, stamp: stampOf(at) });
    placed.add(message.id);
  }
  const left = queued.filter((message) => !placed.has(message.id));
  const { settled, waiting } = settledSends(pending, entries, left, isInline, (at, send) => {
    const known = delivered.keys.get(at);
    return known !== undefined && known.owner !== undefined && known.stamp === stampOf(at) && known.owner !== send.id;
  });
  const keys = new Map(delivered.keys);
  for (const [id, at] of settled) {
    if (at === "queue") continue;
    const stamp = stampOf(at);
    const existing = keys.get(at);
    keys.set(at, { key: existing?.stamp === stamp ? existing.key : `user-${id}`, stamp, owner: id });
  }
  for (const [at, { id, stamp }] of queue) {
    if (keys.get(at)?.stamp !== stamp) keys.set(at, { key: `user-${id}`, stamp });
  }
  const drawn = new Set(waiting.values());
  const inline = left.filter((message) => isInline(message) && !drawn.has(message.id));
  const same = delivered.seen === queued && queue.size === delivered.queue.size && keys.size === delivered.keys.size &&
    [...keys].every(([at, known]) => {
      const prev = delivered.keys.get(at);
      return prev?.key === known.key && prev?.owner === known.owner && prev?.stamp === known.stamp;
    }) &&
    [...queue].every(([at, known]) => {
      const prev = delivered.queue.get(at);
      return prev?.id === known.id && prev?.stamp === known.stamp;
    });
  return { settled, waiting, inline, next: same ? delivered : { keys, queue, seen: queued } };
}
