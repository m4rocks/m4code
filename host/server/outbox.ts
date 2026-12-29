import type { Event } from "@/protocol/Event";

/**
 * What waits for one socket. A device on a slow link takes messages slower than a working session makes them, and a queue
 * of everything would show it each step long after it happened. So what waits is kept as what is still worth saying: a
 * newer copy of something waiting takes its place, and the text is written out only when the socket has room.
 */

/** Messages that may wait for one socket. Past this the client is told to load everything again rather than the queue
 * growing: a client that stops reading must cost the host nothing. */
export const OUTBOX_LIMIT = 1024;

export type Outgoing =
  /** `appends`: the client takes growing text as what was added to it. */
  | { readonly kind: "event"; event: Event; appends: boolean; readonly sent?: (() => void) | undefined }
  /** An answer holding a snapshot. It keeps its place among the events, so none from before it lands on top of it. */
  | { readonly kind: "snapshot"; readonly reply: string }
  /** Events were dropped: the client has to load everything again. */
  | { readonly kind: "resync" }
  /** A notification relayed from a linked peer (`mesh.event` / `mesh.resync`), in place among the replies. */
  | { readonly kind: "mesh"; readonly method: "mesh.event" | "mesh.resync"; readonly params: unknown };

/**
 * What a waiting event means for a newer one: `same`, the newer says all it did; `before`, the newer builds on it and must
 * stay behind it.
 */
type Place = "same" | "before" | "unrelated";

function placeOf(held: Event, next: Event): Place {
  const sameWhen = (same: boolean): Place => (same ? "same" : "before");
  // A state change for a session is a barrier for its entries, either way round: an entry update that arrives after
  // the state must not coalesce back across it (or land before a question the state raised), and a state update must
  // not coalesce back across the entry that precedes it.
  if (next.type === "entry" && held.type === "state" && held.threadId === next.threadId) return "before";
  if (next.type === "state" && held.type === "entry" && held.threadId === next.threadId) return "before";
  if (next.type === "entry") {
    if (held.type === "entry" && held.threadId === next.threadId && held.index === next.index) return "same";
    return held.type === "truncate" && held.threadId === next.threadId ? "before" : "unrelated";
  }
  if (next.type === "state" && held.type === "state" && held.threadId === next.threadId) {
    // A turn that started, ended or asks something is news of its own, and stays behind the words before it. So is a
    // message leaving the queue: ahead of its own entry, it would be nowhere for a moment.
    const [a, b] = [held.state, next.state];
    if (a === b) return "same";
    // Cheap first pass: when the fields that move every update differ, the states cannot be equal, so the
    // whole-object stringify below is skipped. Anything still tied fast is compared in full.
    const tied =
      a.turnStartedAt === b.turnStartedAt &&
      a.pending?.length === b.pending?.length &&
      a.queued?.length === b.queued?.length &&
      a.turns?.length === b.turns?.length &&
      a.mode === b.mode;
    // Full equality: anything in ThreadState changing (plan, mode, cache, checkpoints, ...) is news of its own.
    return sameWhen(tied && JSON.stringify(a) === JSON.stringify(b));
  }
  if (next.type === "thread") {
    if (held.type === "thread" && held.thread.id === next.thread.id) {
      return sameWhen(held.thread.status === next.thread.status && held.thread.statusReason === next.thread.statusReason);
    }
    if (held.type === "threadRemoved" && held.id === next.thread.id) return "before";
  }
  if (next.type === "replicasChanged" && held.type === "replicasChanged") return "same";
  return "unrelated";
}

export class Outbox {
  #waiting: Outgoing[] = [];
  /** Something was dropped, so a resync is owed. */
  #behind = false;
  /** Relayed mesh subscriptions whose events were dropped here: each is owed its own `mesh.resync` once the
   * waiting queue has emptied, keyed by host and subscription so repeats collapse to one. */
  readonly #meshBehind = new Map<string, { readonly hostId: string; readonly subscriptionId: string }>();
  readonly #onOverflow: (() => void) | undefined;

  /** `onOverflow` fires when a snapshot cannot be kept even after evicting every waiting event, because the queue
   * holds only snapshots at the limit: there is nothing left to give up, so the socket itself should go away. */
  constructor(onOverflow?: () => void) {
    this.#onOverflow = onOverflow;
  }

  get isEmpty(): boolean {
    return this.#waiting.length === 0 && !this.#behind && this.#meshBehind.size === 0;
  }

  #meshKey(params: unknown): { readonly key: string; readonly hostId: string; readonly subscriptionId: string } | null {
    if (params === null || typeof params !== "object") return null;
    const { hostId, subscriptionId } = params as { hostId?: unknown; subscriptionId?: unknown };
    if (typeof hostId !== "string" || typeof subscriptionId !== "string") return null;
    return { key: `${hostId}\0${subscriptionId}`, hostId, subscriptionId };
  }

  #noteMeshBehind(params: unknown): void {
    const found = this.#meshKey(params);
    if (found !== null) this.#meshBehind.set(found.key, { hostId: found.hostId, subscriptionId: found.subscriptionId });
  }

  event(event: Event, appends: boolean, sent?: () => void): void {
    // A resync that is owed covers what comes until it goes out.
    if (this.#behind) {
      sent?.();
      return;
    }
    if (event.type === "truncate") {
      const { threadId, len } = event;
      this.#drop((held) => held.type === "entry" && held.threadId === threadId && held.index >= len);
    }
    for (let at = this.#waiting.length - 1; at >= 0; at--) {
      const waiting = this.#waiting[at];
      if (waiting?.kind !== "event") break;
      const place = placeOf(waiting.event, event);
      if (place === "before") break;
      if (place === "same") {
        const held = waiting.event;
        // Only a new message says how it came; an update of it leaves that out.
        const origin = held.type === "entry" ? held.origin : undefined;
        waiting.event = event.type === "entry" && event.origin === undefined && origin !== undefined ? { ...event, origin } : event;
        waiting.appends = appends;
        // Both waiters must hear that what they sent is on its way (or was dropped): chain the callbacks so neither leaks.
        const previous = waiting.sent;
        (waiting as { sent?: (() => void) | undefined }).sent =
          previous !== undefined || sent !== undefined
            ? () => {
                previous?.();
                sent?.();
              }
            : undefined;
        return;
      }
    }
    this.#push({ kind: "event", event, appends, sent });
  }

  /** False when the snapshot could not be kept at all: the queue held only snapshots at the limit. */
  snapshot(reply: string): boolean {
    return this.#push({ kind: "snapshot", reply });
  }

  /** Queue a relayed mesh notification. Like an event (never coalesced, droppable past the limit with a resync owed),
   * but it keeps its place among the snapshot replies around it. */
  mesh(method: "mesh.event" | "mesh.resync", params: unknown): boolean {
    return this.#push({ kind: "mesh", method, params });
  }

  /**
   * Past the limit an event is dropped (and a resync is owed), but a snapshot reply never is: dropping the answer to
   * a call the client is waiting on would leave it hanging, while the events around it can always be re-fetched.
   * So a snapshot at the limit evicts the oldest waiting event instead, and only when there is no event left to
   * evict does it overflow: the callback fires so the socket can be ended, rather than memory growing without bound.
   */
  #push(message: Outgoing): boolean {
    if (this.#waiting.length < OUTBOX_LIMIT) {
      this.#waiting.push(message);
      // A resync that did get queued settles what the drops owed that subscription.
      if (message.kind === "mesh" && message.method === "mesh.resync") {
        const found = this.#meshKey(message.params);
        if (found !== null) this.#meshBehind.delete(found.key);
      }
      return true;
    }
    if (message.kind === "snapshot") {
      const at = this.#waiting.findIndex((waiting) => waiting.kind === "event");
      if (at === -1) {
        this.#onOverflow?.();
        return false;
      }
      const [evicted] = this.#waiting.splice(at, 1);
      if (evicted?.kind === "event") evicted.sent?.();
      else if (evicted?.kind === "mesh") this.#noteMeshBehind(evicted.params);
      this.#behind = true;
      this.#waiting.push(message);
      return true;
    }
    this.#behind = true;
    if (message.kind === "event") message.sent?.();
    else if (message.kind === "mesh") this.#noteMeshBehind(message.params);
    return false;
  }

  /** The client left this conversation. What still waits would otherwise land on the one it loads when it comes back. */
  forget(threadId: string): void {
    this.#drop((held) => (held.type === "entry" || held.type === "truncate" || held.type === "state") && held.threadId === threadId);
  }

  #drop(goes: (held: Event) => boolean): void {
    // Whoever was told "called once it is on its way" must also hear it when it is dropped here, or it waits forever.
    this.#waiting = this.#waiting.filter((waiting) => {
      if (waiting.kind !== "event" || !goes(waiting.event)) return true;
      waiting.sent?.();
      return false;
    });
  }

  /** Events were lost before they got here. */
  missed(): void {
    this.#behind = true;
  }

  next(): Outgoing | null {
    const next = this.#waiting.shift();
    if (next !== undefined) return next;
    if (this.#behind) {
      this.#behind = false;
      return { kind: "resync" };
    }
    const [key, behind] = this.#meshBehind.entries().next().value ?? [];
    if (behind !== undefined) {
      this.#meshBehind.delete(key as string);
      return { kind: "mesh", method: "mesh.resync", params: { hostId: behind.hostId, subscriptionId: behind.subscriptionId } };
    }
    return null;
  }
}

/**
 * The text one socket last got for the message each session is still writing. A reply goes out many times a second while it
 * streams, and whole each time would cost a phone the square of its length; what was added since says the same.
 */
export class SentText {
  readonly #sent = new Map<string, { readonly index: number; readonly thought: boolean; readonly text: string }>();

  /** The event as only its new text, when this socket has the rest. */
  append(event: Event): Event | null {
    if (event.type !== "entry" || event.origin !== undefined) return null;
    const growing = growingText(event.entry);
    const had = this.#sent.get(event.threadId);
    if (growing === null || had === undefined || had.index !== event.index || had.thought !== growing.thought) return null;
    if (!growing.text.startsWith(had.text)) return null;
    return { type: "append", threadId: event.threadId, index: event.index, at: had.text.length, text: growing.text.slice(had.text.length) };
  }

  /** Call once the event is on its way: what was dropped instead is still owed, and goes with the next one. */
  remember(event: Event): void {
    if (event.type === "truncate") this.#sent.delete(event.threadId);
    if (event.type !== "entry") return;
    const growing = growingText(event.entry);
    if (growing !== null) this.#sent.set(event.threadId, { index: event.index, ...growing });
  }

  forget(threadId: string): void {
    this.#sent.delete(threadId);
  }
}

/** A message's text, and whether it is a thought: the entries that grow a few words at a time. */
function growingText(entry: Extract<Event, { type: "entry" }>["entry"]): { readonly thought: boolean; readonly text: string } | null {
  if ("Agent" in entry) return { thought: false, text: entry.Agent };
  return "Thought" in entry ? { thought: true, text: entry.Thought } : null;
}
