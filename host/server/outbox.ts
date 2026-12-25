import type { Event } from "@/protocol/Event";
import type { PendingRequest } from "@/protocol/PendingRequest";
import type { QueuedMessage } from "@/protocol/QueuedMessage";

/** Fast structural check for pending/queued arrays so coalescing avoids deep reflection on every streaming tick. */
function sameById(a: readonly PendingRequest[], b: readonly PendingRequest[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i]!.id !== b[i]!.id || a[i]!.kind !== b[i]!.kind) return false;
  }
  return true;
}

function sameQueued(a: readonly QueuedMessage[], b: readonly QueuedMessage[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i]!.id !== b[i]!.id || a[i]!.text !== b[i]!.text) return false;
  }
  return true;
}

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
  | { readonly kind: "resync" };

/**
 * What a waiting event means for a newer one: `same`, the newer says all it did; `before`, the newer builds on it and must
 * stay behind it.
 */
type Place = "same" | "before" | "unrelated";

function placeOf(held: Event, next: Event): Place {
  const sameWhen = (same: boolean): Place => (same ? "same" : "before");
  if (next.type === "entry") {
    if (held.type === "entry" && held.threadId === next.threadId && held.index === next.index) return "same";
    return held.type === "truncate" && held.threadId === next.threadId ? "before" : "unrelated";
  }
  if (next.type === "state" && held.type === "state" && held.threadId === next.threadId) {
    // A turn that started, ended or asks something is news of its own, and stays behind the words before it. So is a
    // message leaving the queue: ahead of its own entry, it would be nowhere for a moment.
    const [a, b] = [held.state, next.state];
    return sameWhen(a.turnStartedAt === b.turnStartedAt && sameById(a.pending, b.pending) && sameQueued(a.queued, b.queued));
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

  get isEmpty(): boolean {
    return this.#waiting.length === 0 && !this.#behind;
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
        return;
      }
    }
    this.#push({ kind: "event", event, appends, sent });
  }

  snapshot(reply: string): void {
    this.#push({ kind: "snapshot", reply });
  }

  /** Past the limit an answer is dropped like the events: a client that asks and never reads must not fill memory. */
  #push(message: Outgoing): void {
    if (this.#waiting.length >= OUTBOX_LIMIT) {
      this.#behind = true;
      if (message.kind === "event") message.sent?.();
    } else this.#waiting.push(message);
  }

  /** The client left this conversation. What still waits would otherwise land on the one it loads when it comes back. */
  forget(threadId: string): void {
    this.#drop((held) => (held.type === "entry" || held.type === "truncate" || held.type === "state") && held.threadId === threadId);
  }

  #drop(goes: (held: Event) => boolean): void {
    this.#waiting = this.#waiting.filter((waiting) => waiting.kind !== "event" || !goes(waiting.event));
  }

  /** Events were lost before they got here. */
  missed(): void {
    this.#behind = true;
  }

  next(): Outgoing | null {
    const next = this.#waiting.shift();
    if (next !== undefined) return next;
    if (!this.#behind) return null;
    this.#behind = false;
    return { kind: "resync" };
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
