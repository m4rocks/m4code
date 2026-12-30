// A JSON-RPC client of one socket that keeps what the host has said, so a test waits for the host's own signals.

import { expect } from "vite-plus/test";

// oxlint-disable-next-line typescript/no-explicit-any -- what the host answers is read as loose JSON.
export type Json = any;

export const PROTOCOL = 2;

/** The numeric code each `ErrorCode` travels with. */
export const RPC_CODES: Record<string, number> = {
  bad_request: -32602,
  not_found: -32004,
  unauthorized: -32001,
  forbidden: -32003,
  conflict: -32009,
  unsupported: -32010,
  too_large: -32013,
  failed: -32000,
};

export class RpcError extends Error {
  code: number;
  kind: string;
  constructor(error: Json) {
    super(error.message);
    this.code = error.code;
    this.kind = error.data?.code;
  }
}

/** How long for the host to say something. Generous: a loaded CI runner can stall for tens of seconds. */
const WAIT = 60_000;

export class Client {
  ws: WebSocket;
  private next = 1;
  private pending = new Map<number, { resolve: (v: Json) => void; reject: (e: Error) => void }>();
  private watchers = new Set<() => void>();
  /** Every message the host sent, as text, in order. */
  raw: string[] = [];
  events: Json[] = [];
  closed = false;
  entries: Record<string, Json[]> = {};
  states: Record<string, Json> = {};
  threads: Record<string, Json> = {};

  constructor(url: string) {
    this.ws = new WebSocket(url);
    this.ws.onmessage = (message) => {
      const text = String(message.data);
      this.raw.push(text);
      const data = JSON.parse(text);
      if (data.method === "event") {
        this.events.push(data.params);
        this.apply(data.params);
      } else if (this.pending.has(data.id)) {
        const waiter = this.pending.get(data.id)!;
        this.pending.delete(data.id);
        // A thread's answer carries its conversation: take it in the socket's order, before later events.
        if (data.result?.summary && data.result?.entries) {
          const id = data.result.summary.id;
          this.threads[id] = data.result.summary;
          this.states[id] = data.result.state;
          this.entries[id] = [...data.result.entries];
        }
        if (data.error) waiter.reject(new RpcError(data.error));
        else waiter.resolve(data.result);
      }
      this.notify();
    };
    this.ws.onclose = () => {
      this.closed = true;
      for (const waiter of this.pending.values()) waiter.reject(new Error("socket closed"));
      this.pending.clear();
      this.notify();
    };
  }

  private notify() {
    // A watcher that resolves removes itself, which a Set's iteration allows.
    for (const watcher of this.watchers) watcher();
  }

  private apply(event: Json) {
    if (event.type === "entry") (this.entries[event.threadId] ??= [])[event.index] = event.entry;
    if (event.type === "append") {
      const entry = this.entries[event.threadId]?.[event.index];
      const key = entry && ("Agent" in entry ? "Agent" : "Thought");
      // `at` is where the added text belongs, in UTF-16 units.
      if (entry) this.entries[event.threadId][event.index] = { [key!]: entry[key!].slice(0, event.at) + event.text };
    }
    if (event.type === "truncate") this.entries[event.threadId] = (this.entries[event.threadId] ?? []).slice(0, event.len);
    if (event.type === "state") this.states[event.threadId] = event.state;
    if (event.type === "thread") this.threads[event.thread.id] = event.thread;
    if (event.type === "threadRemoved") delete this.threads[event.id];
  }

  open(timeout = 60_000): Promise<this> {
    return new Promise((resolve, reject) => {
      const fail = (why: string) => {
        clearTimeout(timer);
        this.ws.close();
        reject(new Error(`the socket did not open: ${why}`));
      };
      const timer = setTimeout(() => fail("timed out"), timeout);
      this.ws.onopen = () => {
        clearTimeout(timer);
        resolve(this);
      };
      this.ws.onerror = (event) => fail((event as ErrorEvent).message || "error");
    });
  }

  call<T = Json>(method: string, params: Json = {}): Promise<T> {
    const id = this.next++;
    const reply = new Promise<T>((resolve, reject) => this.pending.set(id, { resolve, reject }));
    this.ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    return reply;
  }

  hello(params: Json = {}) {
    return this.call("host.hello", { clientKind: "desktop", clientId: "contract", deviceName: "contract", protocolVersion: PROTOCOL, ...params });
  }

  /** Resolves once `check` holds, looking again after every message; there is no polling. */
  until<T>(what: string, check: () => T, timeout = WAIT): Promise<NonNullable<T>> {
    const first = check();
    if (first) return Promise.resolve(first as NonNullable<T>);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.watchers.delete(watch);
        reject(new Error(`never saw: ${what}\nlast messages: ${this.raw.slice(-8).join("\n").slice(0, 4000)}`));
      }, timeout);
      const watch = () => {
        const found = check();
        if (!found) return;
        clearTimeout(timer);
        this.watchers.delete(watch);
        resolve(found as NonNullable<T>);
      };
      this.watchers.add(watch);
    });
  }

  /** The first event from index `from` on that `match` accepts. */
  event(what: string, match: (event: Json) => boolean, from = 0): Promise<Json> {
    return this.until(what, () => this.events.slice(from).find(match));
  }

  mark(): number {
    return this.events.length;
  }

  text(threadId: string): string {
    return JSON.stringify(this.entries[threadId] ?? []);
  }

  status(id: string): string | undefined {
    return this.threads[id]?.status;
  }

  /** What the agent has said in the session. */
  said(id: string): string {
    return JSON.stringify((this.entries[id] ?? []).filter((entry) => entry && "Agent" in entry));
  }

  /** The turn that says `text` has ended: the words first, since a session also reads idle before its first message. */
  replied(id: string, text: string) {
    return this.until(`"${text}" then idle`, () => this.said(id).includes(text) && this.status(id) === "idle");
  }

  pendingOf(id: string, kind: "permission" | "question") {
    return this.until(`a pending ${kind}`, () => this.states[id]?.pending?.find((p: Json) => p.kind === kind));
  }

  /** A new session, followed by this socket. */
  async create(cwd: string, params: Json = {}): Promise<Json> {
    const thread = await this.call("threads.create", { cwd, harness: "claude", attachments: [], side: false, worktree: false, ...params });
    await this.call("threads.get", { id: thread.id });
    return thread;
  }

  /** A new session whose first turn said `ok: <prompt>` and ended. */
  async chat(cwd: string, prompt = "hello", params: Json = {}): Promise<Json> {
    const thread = await this.create(cwd, { prompt, ...params });
    await this.replied(thread.id, `ok: ${prompt}`);
    return thread;
  }

  /**
   * Send and wait for that turn to be over, for when the words that come back are not `ok: <text>`: an agent seeded
   * with a conversation may find a keyword in it.
   */
  async turn(threadId: string, text: string) {
    const before = this.states[threadId]?.turns?.length ?? 0;
    await this.send(threadId, text);
    await this.until(`the turn of "${text}"`, () => {
      const turns = this.states[threadId]?.turns ?? [];
      return turns.length > before && turns.at(-1).endedAt !== null && this.status(threadId) === "idle";
    });
  }

  send(threadId: string, text: string, params: Json = {}) {
    return this.call("message.send", { threadId, text, attachments: [], steer: false, ...params });
  }

  async say(threadId: string, text: string, reply = `ok: ${text}`) {
    await this.send(threadId, text);
    await this.replied(threadId, reply);
  }

  /** A turn that stays running until `release` answers its permission request. */
  async busy(threadId: string, text = "please approve this") {
    await this.send(threadId, text);
    return this.pendingOf(threadId, "permission");
  }

  async release(threadId: string, optionId: string | null = "allow") {
    const request = await this.pendingOf(threadId, "permission");
    await this.call("approval.respond", { threadId, requestId: request.id, optionId });
  }

  close(): Promise<void> {
    if (this.closed) return Promise.resolve();
    const done = new Promise<void>((resolve) => this.ws.addEventListener("close", () => resolve()));
    this.ws.close();
    return done;
  }
}

/** The call is refused with exactly this code, number and message. */
export async function refuses(call: Promise<unknown>, kind: string, message: string | RegExp) {
  const error = await call.then(
    (result) => new Error(`expected a ${kind} refusal, got ${JSON.stringify(result)}`),
    (why: Error) => why,
  );
  expect(error).toBeInstanceOf(RpcError);
  const refusal = error as RpcError;
  if (typeof message === "string") expect(refusal.message).toBe(message);
  else expect(refusal.message).toMatch(message);
  expect(refusal.kind).toBe(kind);
  expect(refusal.code).toBe(RPC_CODES[kind]);
}
