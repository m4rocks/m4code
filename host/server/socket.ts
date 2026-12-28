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
const REVALIDATE_MS = 30_000;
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
}

/**
 * The calls that must run in the order they arrived: what is typed into one terminal, and its sizes. What the client
 * follows: leaving a session and coming straight back must not end with the leaving. And the messages to one session: two
 * sent in a row, or resent together after a reconnect, reach it as they were written.
 */
export function laneOf(method: string, params: unknown): string | null {
  if (FOLLOWING.has(method)) return "following";
  if (method === "message.send") return `${method} ${text(at(params, "threadId")) ?? ""}`;
  if (method === "terminal.input" || method === "terminal.resize") return `${method} ${text(at(params, "id")) ?? ""}`;
  // Whether a window is in front changes in the order it was said.
  return method === "host.visibility" ? method : null;
}

const FOLLOWING: ReadonlySet<string> = new Set(["host.hello", "threads.get", "threads.unsubscribe"]);

/** One socket, from the moment it opens until it closes. */
export class ClientSocket {
  readonly #socket: WebSocket;
  readonly #needs: SocketNeeds;
  readonly #outbox = new Outbox();
  readonly #sent = new SentText();
  readonly #lanes = new Map<string, Effect.Effect<void>[]>();
  readonly #client: Client;
  #closed = false;
  /** One event at a time: what is still in the outbox can be replaced by something newer, what was sent cannot. */
  #sending = false;
  #checkedAt: number | null = null;
  /** Events that came while a snapshot is made, which must follow it. Null when none is. */
  #held: Published[] | null = null;
  /** More events were held than there is room for. */
  #overflowed = false;

  constructor(socket: WebSocket, identity: Identity, needs: SocketNeeds) {
    this.#socket = socket;
    this.#needs = needs;
    this.#client = {
      connection: v7(),
      identity,
      subscriptions: new Set(),
      appends: false,
      lazyImages: false,
      isGone: () => this.#closed,
    };
    const unsubscribe = needs.events.subscribe((published) => this.#onEvent(published));
    let missedPings = 0;
    const revalidate = setInterval(() => {
      if (!needs.stillPaired()) {
        this.#socket.close();
        return;
      }
      // Drop dead sockets (such as a sleeping phone) after two unanswered pings so push notices are not suppressed.
      if (typeof socket.ping === "function") {
        if (missedPings >= 2) {
          socket.terminate();
          return;
        }
        missedPings += 1;
        socket.ping();
      }
    }, REVALIDATE_MS);
    socket.on("pong", () => {
      missedPings = 0;
    });
    socket.on("message", (data, binary) => {
      missedPings = 0;
      if (!binary) this.#onMessage((data as Buffer).toString("utf8"));
    });
    // A broken socket closes as well; without a listener its error would end the host.
    socket.on("error", () => undefined);
    socket.on("close", () => {
      this.#closed = true;
      clearInterval(revalidate);
      unsubscribe();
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
    const call = this.#call(id, method, params);
    // Each call runs on its own, so a slow one (a git push) never holds up the socket.
    if (lane === null) this.#needs.fork(call);
    else this.#inLane(lane, call);
  }

  /** Stop listening to this client at once: what is already on its way in is not answered. */
  #close(): void {
    this.#closed = true;
    this.#socket.close();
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

  #call(id: unknown, method: string, params: unknown): Effect.Effect<void> {
    const holds = method === "threads.get" || method === "host.hello";
    return Effect.suspend(() => {
      if (this.#closed) return Effect.void;
      if (holds) this.#held = [];
      return this.#needs.dispatch(this.#client, method, params);
    }).pipe(
      Effect.catchDefect((defect) =>
        Effect.andThen(Effect.logError("a call broke", { method }, defect), refuse("failed", "Something went wrong in m4code. Its log says what.")),
      ),
      Effect.match({
        onSuccess: (result): object => ({ jsonrpc: "2.0", id, result: result ?? null }),
        onFailure: ({ code, message }: RpcError): object => ({ jsonrpc: "2.0", id, error: { code: this.#needs.codeNumber(code), message, data: { code } } }),
      }),
      Effect.map((reply) => {
        if (!this.#admitted()) {
          // Also how one that signs itself out hears that it did.
          this.#send({ jsonrpc: "2.0", id, result: null });
          return this.#close();
        }
        if (method === "threads.unsubscribe") this.#left(text(at(params, "id")) ?? "");
        if (holds) this.#answerWithSnapshot(reply);
        else this.#send(reply);
      }),
    );
  }

  #left(threadId: string): void {
    this.#outbox.forget(threadId);
    this.#sent.forget(threadId);
  }

  /** What came while the snapshot was made goes after it, or the client would lose the newer of the two. */
  #answerWithSnapshot(reply: object): void {
    const held = this.#held ?? [];
    this.#held = null;
    this.#outbox.snapshot(JSON.stringify(reply));
    for (const published of held) this.#onEvent(published);
    if (this.#overflowed) this.#outbox.missed();
    this.#overflowed = false;
    this.#pump();
  }

  #send(reply: object): void {
    if (this.#closed) return;
    if (this.#socket.bufferedAmount > MAX_UNREAD) {
      this.#socket.terminate();
      return;
    }
    this.#socket.send(JSON.stringify(reply), () => undefined);
  }

  // ---- events --------------------------------------------------------------------------------------------------------

  #onEvent(published: Published): void {
    if (published.nativeOnly || (published.socket !== null && published.socket !== this.connection)) return;
    if (this.#closed || !this.#admitted()) return;
    if (this.#held !== null) {
      if (this.#held.length < MAX_HELD) this.#held.push(published);
      else {
        this.#overflowed = true;
        published.sent?.();
      }
      return;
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
