import { Effect } from "effect";
import type { WebSocket } from "ws";

import type { ErrorCode } from "@/protocol/ErrorCode";
import type { Event } from "@/protocol/Event";

import { refuse, type RpcError } from "../base/errors.ts";
import { at, isObject, text } from "../base/json.ts";
import { v7 } from "../base/uuid.ts";
import type { EventBus, Published } from "../core/events.ts";
import { withoutImages } from "../harness/thread/entry.ts";
import type { Identity } from "./auth.ts";
import type { Client, Dispatch } from "./client.ts";
import { Outbox, SentText } from "./outbox.ts";

/** How often a paired device is checked again, so a revoked one loses a socket that went quiet before its next call. */
export const REVALIDATE_MS = 30_000;
/** How often a socket is pinged to tell a live device from a sleeping one. Deliberately separate from pairing
 * revalidation: a zombie socket should be gone in about two ping cycles, not whenever the token next came due. */
export const PING_MS = 15_000;
/** Consecutive unanswered pings after which a socket is terminated: two at 15 s apart is about 30 s worst case. */
export const MAX_MISSED_PINGS = 2;
/** A client that asks and never reads is let go of once this much waits for it. */
const MAX_UNREAD = 64 * 1024 * 1024;
/** Events that may gather while an answer that holds a snapshot is made. */
const MAX_HELD = 4096;

/** JSON-RPC's numbers for the refusals. */
export type CodeNumber = (code: ErrorCode) => number;

export interface SocketNeeds {
  readonly events: EventBus;
  readonly dispatch: Dispatch;
  readonly codeNumber: CodeNumber;
  readonly fork: (effect: Effect.Effect<unknown>) => void;
  /** Whether the token this socket came with is still good. */
  readonly stillPaired: () => boolean;
  /** Moves whenever a device is revoked, so a token is only looked up again then, not for every key typed. */
  readonly revocations: () => number;
  /** The socket is gone: end what it opened. */
  readonly closed: (connection: string) => Effect.Effect<void>;
  /** Ping cadence for zombie detection; defaults to {@link PING_MS}. Injectable so tests need not wait 15 s. */
  readonly pingIntervalMs?: number;
  /** Pairing revalidation cadence; defaults to {@link REVALIDATE_MS}. */
  readonly revalidateMs?: number;
  /** Unanswered pings tolerated before terminating; defaults to {@link MAX_MISSED_PINGS}. */
  readonly maxMissedPings?: number;
}

/**
 * The calls that must run in the order they arrived: what is typed into one terminal, and its sizes. What the client
 * follows: leaving a session and coming straight back must not end with the leaving. And the messages to one session: two
 * sent in a row, or resent together after a reconnect, reach it as they were written.
 */
export function laneOf(method: string, params: unknown): string | null {
  // The following calls are sharded per thread: refetching two sessions after a reconnect must not wait behind
  // each other, while leaving a session and coming straight back still run in order on that session's lane.
  if (method === "host.hello") return "following:hello";
  if (method === "threads.get" || method === "threads.unsubscribe") return `following:${text(at(params, "id")) ?? ""}`;
  if (method === "message.send") return `${method} ${text(at(params, "threadId")) ?? ""}`;
  if (method === "terminal.input" || method === "terminal.resize") return `${method} ${text(at(params, "id")) ?? ""}`;
  // Whether a window is in front changes in the order it was said.
  return method === "host.visibility" ? method : null;
}

/**
 * Events gathered while one snapshot is being made, which must follow that snapshot. Each snapshot reply in flight
 * has its own context (`threadId` null for `host.hello`, which concerns everything), so concurrent refetches for
 * different threads cannot overwrite each other's held events. Replies publish through a FIFO gate in arrival
 * order, so a later snapshot can never land in the outbox ahead of an earlier one that finished after it.
 */
interface HoldContext {
  readonly seq: number;
  readonly threadId: string | null;
  events: Published[];
  overflowed: boolean;
}

/** Whether an event belongs behind a snapshot: everything belongs behind a hello, and a thread's own events
 * (by its publish tag, or by the thread its payload names) behind that thread's snapshot. */
function heldFor(hold: HoldContext, published: Published): boolean {
  if (hold.threadId === null) return true;
  if (published.thread !== null) return published.thread === hold.threadId;
  const { event } = published;
  const threadId =
    event.type === "entry" || event.type === "append" || event.type === "truncate" || event.type === "state" || event.type === "notify"
      ? event.threadId
      : event.type === "thread"
        ? event.thread.id
        : event.type === "threadRemoved"
          ? event.id
          : null;
  return threadId === hold.threadId;
}

/** One socket, from the moment it opens until it closes. */
export class ClientSocket {
  readonly #socket: WebSocket;
  readonly #needs: SocketNeeds;
  readonly #outbox: Outbox;
  readonly #sent = new SentText();
  readonly #lanes = new Map<string, Effect.Effect<void>[]>();
  readonly #client: Client;
  #closed = false;
  #terminating = false;
  /** One event at a time: what is still in the outbox can be replaced by something newer, what was sent cannot. */
  #sending = false;
  #checkedAt: number | null = null;
  /** One context per snapshot reply in flight, keyed by its arrival sequence. */
  readonly #holds = new Map<number, HoldContext>();
  /** Finished snapshot replies waiting for their turn at the FIFO publish gate. */
  readonly #pendingAnswers = new Map<number, object>();
  #nextHoldSeq = 0;
  #nextPublishSeq = 0;
  /** The gate `threads.get` waits behind while a `host.hello` that arrived before it is still running. */
  #helloPromise: Promise<void> | null = null;
  #releaseHello: (() => void) | null = null;
  #helloDone = true;

  constructor(socket: WebSocket, identity: Identity, needs: SocketNeeds) {
    this.#socket = socket;
    this.#needs = needs;
    this.#outbox = new Outbox(() => this.#terminate());
    this.#client = {
      connection: v7(),
      identity,
      subscriptions: new Set(),
      appends: false,
      lazyImages: false,
      isGone: () => this.#closed,
      sendMesh: (message) => {
        if (this.#closed) return;
        this.#outbox.mesh(message.method, message.params);
        this.#pump();
      },
    };
    const unsubscribe = needs.events.subscribe((published) => this.#onEvent(published));
    // Zombie detection and pairing revalidation run on their own timers. Only a `pong` answers a ping: a message
    // from the client proves it can send, not that it is still reading, so it must not reset the count. The first
    // ping goes out at once, so two unanswered interval pings after it terminate the socket about 30 s in.
    let missedPings = 0;
    const maxMissedPings = needs.maxMissedPings ?? MAX_MISSED_PINGS;
    const ping = (): void => {
      socket.ping();
      missedPings += 1;
    };
    if (typeof socket.ping === "function") ping();
    const pingTimer = setInterval(() => {
      if (typeof socket.ping !== "function") return;
      // Drop dead sockets (such as a sleeping phone) after two unanswered pings so push notices are not suppressed.
      if (missedPings >= maxMissedPings) {
        this.#terminate();
        return;
      }
      ping();
    }, needs.pingIntervalMs ?? PING_MS);
    const revalidate = setInterval(() => {
      if (!needs.stillPaired()) this.#socket.close();
    }, needs.revalidateMs ?? REVALIDATE_MS);
    socket.on("pong", () => {
      missedPings = 0;
    });
    socket.on("message", (data, binary) => {
      if (!binary) this.#onMessage((data as Buffer).toString("utf8"));
    });
    // A broken socket closes as well; without a listener its error would end the host.
    socket.on("error", () => undefined);
    socket.on("close", () => {
      this.#closed = true;
      clearInterval(pingTimer);
      clearInterval(revalidate);
      unsubscribe();
      this.#releaseHelloGate();
      // Events held for a snapshot that will never publish still owe their sender an answer.
      const settled = new Set<Published>();
      for (const hold of this.#holds.values()) {
        for (const published of hold.events) {
          if (settled.has(published)) continue;
          settled.add(published);
          published.sent?.();
        }
      }
      this.#holds.clear();
      this.#pendingAnswers.clear();
      this.#lanes.clear();
      needs.fork(needs.closed(this.connection));
    });
  }

  get connection(): string {
    return this.#client.connection;
  }

  // ---- calls ---------------------------------------------------------------------------------------------------------

  /** Whether this device's pairing stands. One that was revoked makes no more calls, hears no more events, and gets
   * nothing from a call that was still running. */
  #admitted(): boolean {
    const revocations = this.#needs.revocations();
    if (this.#checkedAt === revocations) return true;
    if (!this.#needs.stillPaired()) return false;
    this.#checkedAt = revocations;
    return true;
  }

  #onMessage(raw: string): void {
    if (this.#closed) return;
    if (!this.#admitted()) return this.#close();
    let request: unknown;
    try {
      request = JSON.parse(raw);
    } catch {
      return this.#send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
    }
    const id = at(request, "id") ?? null;
    const method = text(at(request, "method")) ?? "";
    const params = isObject(request) && Object.hasOwn(request, "params") ? request["params"] : {};
    if (method === "ping") return this.#send({ jsonrpc: "2.0", id, result: "pong" });
    const lane = laneOf(method, params);
    // Snapshot replies take their arrival sequence here, and a `threads.get` pipelined behind a `host.hello`
    // waits for that hello before its own dispatch starts.
    let holdSeq: number | undefined;
    let holdThread: string | null | undefined;
    let helloGate: Promise<void> | null = null;
    if (method === "host.hello") {
      holdSeq = this.#nextHoldSeq++;
      holdThread = null;
      if (this.#helloDone) {
        this.#helloDone = false;
        this.#helloPromise = new Promise<void>((resolve) => {
          this.#releaseHello = resolve;
        });
      }
    } else if (method === "threads.get") {
      holdSeq = this.#nextHoldSeq++;
      holdThread = text(at(params, "id")) ?? "";
      if (!this.#helloDone) helloGate = this.#helloPromise;
    }
    const call = this.#call(id, method, params, holdSeq, holdThread, helloGate);
    // Each call runs on its own, so a slow one (a git push) never holds up the socket.
    if (lane === null) this.#needs.fork(call);
    else this.#inLane(lane, call);
  }

  /** Stop listening to this client at once: what is already on its way in is not answered. */
  #close(): void {
    this.#closed = true;
    this.#socket.close();
  }

  /** End the socket for good, once: a zombie, or a client whose outbox holds nothing but snapshots. */
  #terminate(): void {
    if (this.#closed || this.#terminating) return;
    this.#terminating = true;
    if (typeof this.#socket.terminate === "function") this.#socket.terminate();
    else this.#socket.close();
  }

  #releaseHelloGate(): void {
    if (this.#helloDone) return;
    this.#helloDone = true;
    const release = this.#releaseHello;
    this.#releaseHello = null;
    release?.();
  }

  #inLane(lane: string, call: Effect.Effect<void>): void {
    const waiting = this.#lanes.get(lane);
    if (waiting !== undefined) {
      waiting.push(call);
      return;
    }
    const queue = [call];
    this.#lanes.set(lane, queue);
    this.#needs.fork(
      Effect.gen({ self: this }, function* () {
        for (let next = queue.shift(); next !== undefined; next = queue.shift()) yield* next;
        if (this.#lanes.get(lane) === queue) this.#lanes.delete(lane);
      }),
    );
  }

  #call(
    id: unknown,
    method: string,
    params: unknown,
    holdSeq?: number,
    holdThread?: string | null,
    helloGate?: Promise<void> | null,
  ): Effect.Effect<void> {
    const holds = holdSeq !== undefined;
    const start = Effect.suspend(() => {
      if (this.#closed) return Effect.void;
      if (holds) this.#holds.set(holdSeq, { seq: holdSeq, threadId: holdThread ?? null, events: [], overflowed: false });
      return this.#needs.dispatch(this.#client, method, params);
    });
    const gated = helloGate ? Effect.promise(() => helloGate).pipe(Effect.andThen(start)) : start;
    return gated.pipe(
      Effect.catchDefect((defect) =>
        Effect.andThen(Effect.logError("a call broke", { method }, defect), refuse("failed", "Something went wrong in m4code. Its log says what.")),
      ),
      Effect.match({
        onSuccess: (result): object => ({ jsonrpc: "2.0", id, result: result ?? null }),
        onFailure: ({ code, message }: RpcError): object => ({ jsonrpc: "2.0", id, error: { code: this.#needs.codeNumber(code), message, data: { code } } }),
      }),
      Effect.map((reply) => {
        // The hello is finished however it ended, so anything gated behind it may run now.
        if (method === "host.hello") this.#releaseHelloGate();
        if (!this.#admitted()) {
          // Also how one that signs itself out hears that it did.
          this.#send({ jsonrpc: "2.0", id, result: null });
          return this.#close();
        }
        if (method === "threads.unsubscribe") this.#left(text(at(params, "id")) ?? "");
        if (holds) this.#answerWithSnapshot(holdSeq, reply);
        else this.#send(reply);
      }),
    );
  }

  #left(threadId: string): void {
    this.#outbox.forget(threadId);
    this.#sent.forget(threadId);
  }

  /**
   * Snapshot replies publish into the outbox in the order their calls arrived, even when a later call finished
   * first: until its turn, a finished reply waits here.
   */
  #answerWithSnapshot(seq: number, reply: object): void {
    this.#pendingAnswers.set(seq, reply);
    while (this.#pendingAnswers.has(this.#nextPublishSeq)) {
      const next = this.#nextPublishSeq++;
      const answer = this.#pendingAnswers.get(next)!;
      this.#pendingAnswers.delete(next);
      this.#publishSnapshot(next, answer);
      // Publishing may have ended the socket (an outbox holding only snapshots): nothing further goes out.
      if (this.#closed || this.#terminating) {
        this.#pendingAnswers.clear();
        return;
      }
    }
  }

  /** What came while the snapshot was made goes after it, or the client would lose the newer of the two. */
  #publishSnapshot(seq: number, reply: object): void {
    const hold = this.#holds.get(seq);
    if (hold !== undefined) this.#holds.delete(seq);
    if (!this.#outbox.snapshot(JSON.stringify(reply))) {
      // The outbox overflow signal has terminated the socket. Held events will never be sent, so answer their
      // senders here rather than leaving whoever waits on them hanging.
      if (hold !== undefined) {
        for (const published of hold.events) {
          for (const other of this.#holds.values()) other.events = other.events.filter((held) => held !== published);
          published.sent?.();
        }
      }
      return;
    }
    if (hold !== undefined) {
      for (const published of hold.events) {
        // An event held behind several snapshots goes out once, after the last snapshot still covering it.
        // While another hold remains that covers this event, neither replay it nor strike it from that hold:
        // replaying it here would land it ahead of that snapshot, whose older state would then publish after
        // the newer event and overwrite it. That hold replays it when its own turn comes.
        const stillHeld = [...this.#holds.values()].some(
          (other) => heldFor(other, published) || other.events.includes(published),
        );
        if (stillHeld) continue;
        this.#onEvent(published, true);
      }
      if (hold.overflowed) this.#outbox.missed();
    }
    this.#pump();
  }

  #send(reply: object): void {
    if (this.#closed) return;
    if (this.#socket.bufferedAmount > MAX_UNREAD) {
      this.#terminate();
      return;
    }
    this.#socket.send(JSON.stringify(reply), () => undefined);
  }

  // ---- events --------------------------------------------------------------------------------------------------------

  #onEvent(published: Published, replaying = false): void {
    if (published.nativeOnly || (published.socket !== null && published.socket !== this.connection)) return;
    if (this.#closed || !this.#admitted()) return;
    if (!replaying && this.#holds.size > 0) {
      let captured = false;
      let kept = false;
      for (const hold of this.#holds.values()) {
        if (!heldFor(hold, published)) continue;
        captured = true;
        if (hold.events.length < MAX_HELD) {
          hold.events.push(published);
          kept = true;
        } else hold.overflowed = true;
      }
      // Held by nobody that still has room: tell its sender at once instead of leaving it waiting.
      if (captured) {
        if (!kept) published.sent?.();
        return;
      }
    }
    const { event, thread } = published;
    if (thread === null) this.#outbox.event(event, false, published.sent);
    else if (this.#client.subscriptions.has(thread)) this.#outbox.event(this.#client.lazyImages ? lighter(event) : event, this.#client.appends);
    else return;
    this.#pump();
  }

  /** Send what waits, for as long as the socket takes it. */
  #pump(): void {
    if (this.#sending || this.#closed) return;
    const next = this.#outbox.next();
    if (next === null) return;
    this.#sending = true;
    let words: string;
    if (next.kind === "snapshot") words = next.reply;
    else if (next.kind === "mesh") words = JSON.stringify({ jsonrpc: "2.0", method: next.method, params: next.params });
    else if (next.kind === "resync") words = JSON.stringify({ jsonrpc: "2.0", method: "resync", params: {} });
    else {
      const params = (next.appends ? this.#sent.append(next.event) : null) ?? next.event;
      words = JSON.stringify({ jsonrpc: "2.0", method: "event", params });
      if (next.appends) this.#sent.remember(next.event);
    }
    this.#socket.send(words, () => {
      this.#sending = false;
      if (next.kind === "event") next.sent?.();
      this.#pump();
    });
  }
}

const lighter = (event: Event): Event => (event.type === "entry" ? { ...event, entry: withoutImages(event.entry) } : event);
