import { randomUUID } from "node:crypto";

import { Effect } from "effect";

import type { Event } from "@/protocol/Event";

/** An event on its way to the clients, and who it is for. */
export interface Published {
  readonly event: Event;
  /** The thread it belongs to, so only its subscribers receive it. */
  readonly thread: string | null;
  /** The one socket it is for: the output of a terminal or a language server that socket opened. Decided when it is
   * published, since the terminal may be gone by the time a socket's queue reaches it. */
  readonly socket: string | null;
  /** Only the desktop window acts on it. */
  readonly nativeOnly: boolean;
  /** A notice that went out by web push, so the desktop of an absent user does not show it too. */
  readonly pushed?: boolean;
  /** Called once it is on its way, or was dropped, so that whoever sends a lot can wait for a slow client. */
  readonly sent?: () => void;
}

/** Everything the host tells its clients goes through here, in the order it happened. */
export class EventBus {
  /** Per-process identity paired with `seq` so conditional `host.hello` never mistakes a restarted host. */
  readonly bootId = randomUUID();
  readonly #listeners = new Set<(published: Published) => void>();
  #seq = 0;

  /** Hear every event from now on, until the returned function is called. A listener must only take the event in. */
  subscribe(listener: (published: Published) => void): () => void {
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  }

  /** The number of the last change to the session or project lists. */
  get seq(): number {
    return this.#seq;
  }

  nextSeq(): number {
    return ++this.#seq;
  }

  publish(event: Event): void {
    this.#send({ event, thread: null, socket: null, nativeOnly: false });
  }

  publishThread(event: Event, thread: string): void {
    this.#send({ event, thread, socket: null, nativeOnly: false });
  }

  /** Publish to the socket that owns what the event is about, or to every socket when none does (a host job's). */
  publishTo(event: Event, socket: string | null): void {
    this.#send({ event, thread: null, socket, nativeOnly: false });
  }

  /** Publish to one socket, done once it took the event. A socket that is gone never does: end what waits with it. */
  deliverTo(event: Event, socket: string): Effect.Effect<void> {
    return Effect.callback((resume) => {
      this.#send({ event, thread: null, socket, nativeOnly: false, sent: () => resume(Effect.void) });
    });
  }

  publishNotice(event: Event, nativeOnly: boolean, pushed: boolean): void {
    this.#send({ event, thread: null, socket: null, nativeOnly, pushed });
  }

  #send(published: Published): void {
    for (const listener of this.#listeners) listener(published);
  }
}
