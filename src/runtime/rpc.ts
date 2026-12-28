import type { ErrorCode } from "@/protocol/ErrorCode";

/**
 * The transport: one WebSocket speaking JSON-RPC 2.0 to the host (see `host/CONTRACT.md`).
 *
 * Requests in flight or made while the socket is down are kept and sent when it comes back: mutating
 * methods carry a `commandId`, so the host replays the first result instead of running the command twice.
 */

export const PROTOCOL_VERSION = 2;

export class ProtocolMismatchError extends Error {
  readonly hostVersion: number;

  constructor(hostVersion: number) {
    super("Update m4code");
    this.name = "ProtocolMismatchError";
    this.hostVersion = hostVersion;
  }
}

/** The socket surface `Connection` needs, so tests can hand it a fake. */
export interface SocketLike {
  readyState: number;
  send(data: string): void;
  close(): void;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: string }) => void) | null;
  onclose: ((event: unknown) => void) | null;
  onerror: ((event: unknown) => void) | null;
}

export type ConnectionStatus = "connecting" | "open" | "reconnecting" | "offline";

/** A JSON-RPC failure. `code` is the host's stable string code, `message` is shown verbatim. */
export class RpcError extends Error {
  readonly code: ErrorCode | "unknown";

  constructor(message: string, code: ErrorCode | "unknown") {
    super(message);
    this.name = "RpcError";
    this.code = code;
  }
}

/** Methods that only read: everything else is a mutation and gets a `commandId`. */
const READ_VERBS = [
  "get",
  "list",
  "status",
  "diff",
  "read",
  "search",
  "browse",
  "windows",
  "spend",
  "hello",
  "preview",
  "checkpointDiff",
  "branches",
  "generateMessage",
  "toolImage",
];

export function isMutating(method: string): boolean {
  const dot = method.indexOf(".");
  const verb = dot === -1 ? method : method.slice(dot + 1);
  return !READ_VERBS.some((read) => verb === read || verb.startsWith(read));
}

/**
 * Methods that never carry a `commandId`. Terminal and language server traffic is one request per keystroke: the
 * host has nothing to deduplicate, and would keep a result for each.
 */
const UNREPEATABLE = new Set(["terminal.input", "terminal.resize", "lsp.send", "peers.invite"]);

/**
 * Methods whose result hands back a PTY owned by the calling socket. The host kills those PTYs when the socket
 * drops, so replaying the `commandId` receipt after a reconnect would return the id of a dead terminal. Requeued
 * calls to these methods go out without their `commandId`, so the host runs them fresh on the new socket and
 * answers with a live id — which is what every caller reads off the resolved promise.
 */
const SOCKET_BOUND = new Set(["terminal.open", "harness.install", "harness.signIn"]);

/** Whether a request gets a `commandId`, so a retry after a drop replays the first result instead of rerunning. */
export function needsCommandId(method: string): boolean {
  // Replication has its own durable revisions and receipts, including continuation retries.
  return !method.startsWith("replicas.") && isMutating(method) && !UNREPEATABLE.has(method);
}

const CONNECTING = 0;
const OPEN = 1;
const BACKOFF_START = 150;
const BACKOFF_MAX = 4_000;
const PING_EVERY = 10_000;
const SILENCE_LIMIT = 22_000;
/** How long a socket has to answer the ping `check()` sends before it is replaced. */
const RESUME_DEADLINE = 1_200;
/**
 * The same, and how long a socket may be silent, while a whole conversation is on its way. It comes as one message
 * and everything after it waits behind it, so a slow link says nothing until all of it is here. Replacing the socket
 * would start the download over.
 */
const LOADING_RESUME_DEADLINE = 20_000;
const LOADING_SILENCE_LIMIT = 180_000;
/** How long a socket may stay in CONNECTING before it is dropped and retried. */
const CONNECT_TIMEOUT = 8_000;
/**
 * How long a handshake may take around the page waking, when it may be on a network the phone has left. One that is
 * older by then is replaced at once. Not much shorter: waking comes as several events seconds apart, and giving up a
 * handshake that was getting somewhere costs `ABANDONED_HOLD_MS`.
 */
const RESUME_CONNECT_DEADLINE = 4_000;
/** WebKit starts no handshake with a host until 5.3 s after an unfinished one with it was closed. It does not say so. */
const ABANDONED_HOLD_MS = 5_500;
/** Failed attempts, and how long without a socket, after which the status reads `offline`. Still retrying. */
const OFFLINE_AFTER = 3;
const OFFLINE_AFTER_MS = 6_000;

export interface ConnectionOptions {
  url: string;
  token?: string | null;
  /** Injectable for tests. */
  createSocket?: (url: string) => SocketLike;
  pingEvery?: number;
  silenceLimit?: number;
  connectTimeout?: number;
  /** Injectable for tests. */
  now?: () => number;
}

interface InFlight {
  body: string;
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  answer?: Promise<unknown>;
}

function withConnectionParams(url: string, token: string | null | undefined): string {
  if (!url) return url;
  const separator = url.includes("?") ? "&" : "?";
  const versioned = `${url}${separator}protocol=${PROTOCOL_VERSION}`;
  return token ? `${versioned}&token=${encodeURIComponent(token)}` : versioned;
}

/** The sockets index.html started before the bundles loaded, keyed by their full connection URL. */
function takeEarlySocket(url: string): SocketLike | null {
  if (typeof window === "undefined") return null;
  const early = (window as Window & { __m4early?: unknown }).__m4early;
  if (!(early instanceof Map)) return null;
  const socket = early.get(url) as SocketLike | undefined;
  early.delete(url);
  if (socket === undefined) return null;
  if (socket.readyState === CONNECTING || socket.readyState === OPEN) return socket;
  try {
    socket.close();
  } catch {
    // A discarded socket is already closed.
  }
  return null;
}

function backoffMs(attempt: number): number {
  const base = Math.min(BACKOFF_START * 2 ** Math.max(attempt - 1, 0), BACKOFF_MAX);
  return Math.round(base * (0.8 + Math.random() * 0.4));
}

/** A request body without its `commandId`, so the host runs the call fresh instead of replaying a receipt. */
function withoutCommandId(body: string): string {
  const { params, ...call } = JSON.parse(body) as { params: Record<string, unknown> };
  const { commandId: _, ...rest } = params;
  return JSON.stringify({ ...call, params: rest });
}

export class Connection {
  private readonly url: string;
  private readonly createSocket: (url: string) => SocketLike;
  private readonly pingEvery: number;
  private readonly silenceLimit: number;
  private readonly connectTimeout: number;
  private readonly now: () => number;

  private socket: SocketLike | null = null;
  private status: ConnectionStatus = "connecting";
  private attempt = 0;
  private nextId = 1;
  private closed = false;
  private lastMessageAt = 0;
  /** When the current socket's handshake could begin, which is later than it was made while WebKit holds it back. */
  private startedAt = 0;
  private heldUntil = 0;
  /** Since when there has been no open socket. */
  private lostAt = 0;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private checkTimer: ReturnType<typeof setTimeout> | null = null;
  private checkDeadlineAt: number | null = null;
  private checkAliveCallbacks: (() => void)[] = [];
  /** The id of the ping `check()` is waiting on, answered by the host like any request. */
  private checkId: string | null = null;
  private nextCheck = 1;
  private connectTimer: ReturnType<typeof setTimeout> | null = null;
  private connectDeadlineAt: number | null = null;

  private readonly inFlight = new Map<number, InFlight>();
  /** Ids sent on the current socket, in send order, so a drop can requeue them. */
  private sent: number[] = [];
  /** Ids waiting for a socket, in the order they go out. */
  private queued: number[] = [];

  private readonly statusListeners = new Set<(status: ConnectionStatus) => void>();
  private readonly eventListeners = new Set<(method: string, params: unknown) => void>();

  constructor(options: ConnectionOptions) {
    this.url = withConnectionParams(options.url, options.token);
    this.createSocket =
      options.createSocket ??
      ((url) => takeEarlySocket(url) ?? (new WebSocket(url) as unknown as SocketLike));
    this.pingEvery = options.pingEvery ?? PING_EVERY;
    this.silenceLimit = options.silenceLimit ?? SILENCE_LIMIT;
    this.connectTimeout = options.connectTimeout ?? CONNECT_TIMEOUT;
    this.now = options.now ?? (() => Date.now());
  }

  getStatus(): ConnectionStatus {
    return this.status;
  }

  onStatus(listener: (status: ConnectionStatus) => void): () => void {
    this.statusListeners.add(listener);
    return () => this.statusListeners.delete(listener);
  }

  /** Host notifications, `method: "event"`, with the `Event` payload. */
  onEvent(listener: (method: string, params: unknown) => void): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  /**
   * Starts the connection, or replaces the current socket with a fresh one. Called again after pairing, when the
   * cookie that authenticates the upgrade finally exists: the socket on screen was refused at the handshake, so
   * nothing but a new one can carry the cookie.
   */
  connect(): void {
    this.replace(this.connectTimeout);
  }

  private replace(connectTimeout: number): void {
    this.closed = false;
    this.attempt = 0;
    this.lostAt = this.now();
    this.clearTimers();
    this.detach();
    this.open(connectTimeout);
  }

  private replaceOnResume(): void {
    this.replace(Math.min(this.connectTimeout, RESUME_CONNECT_DEADLINE));
  }

  /** Sends a request. While the socket is down it is queued and sent once the socket opens. */
  request<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    if (this.closed || (method.startsWith("replicas.") && this.status !== "open")) return Promise.reject(new Error("Device disconnected."));
    const id = this.nextId++;
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      params: this.bodyParams(method, params),
    });
    const answer = new Promise<T>((resolve, reject) => {
      this.inFlight.set(id, {
        body,
        method,
        resolve: resolve as (value: unknown) => void,
        reject,
      });
      this.deliver(id);
    });
    const entry = this.inFlight.get(id);
    if (entry) entry.answer = answer;
    return answer;
  }

  /**
   * Checks the connection after the page comes back (a phone unlocked, the app switched back to, the network
   * returned). A mobile browser freezes a backgrounded socket and may still call it open (or stuck in CONNECTING),
   * and the silence check alone takes up to `silenceLimit` to notice; so an open socket must answer a ping within
   * `deadline`, a CONNECTING socket from before the page slept is replaced immediately, and one that is down retries
   * now instead of waiting out its backoff. `onAlive` runs only when an already-open socket answers the ping.
   */
  check(deadline = this.loadingConversation() ? LOADING_RESUME_DEADLINE : RESUME_DEADLINE, onAlive?: () => void): void {
    if (this.closed) return;
    const socket = this.socket;
    if (socket !== null && socket.readyState === CONNECTING) {
      if (this.now() - this.startedAt >= RESUME_CONNECT_DEADLINE) {
        this.replaceOnResume();
        return;
      }
      // Keep a fresh handshake, but cap its remaining wait so a stale-interface retry cannot stall for connectTimeout.
      const capAt = this.startedAt + Math.min(this.connectTimeout, RESUME_CONNECT_DEADLINE);
      if (this.connectDeadlineAt === null || capAt < this.connectDeadlineAt) {
        this.armConnectTimer(socket, Math.max(0, capAt - this.now()));
      }
      return;
    }
    if (socket === null || socket.readyState !== OPEN || this.status !== "open") {
      this.replaceOnResume();
      return;
    }
    if (onAlive !== undefined) this.checkAliveCallbacks.push(onAlive);
    const targetAt = this.now() + deadline;
    // Do not extend an already-running resume check if visibility/focus/online fire back-to-back.
    if (this.checkTimer !== null && this.checkDeadlineAt !== null) {
      if (targetAt < this.checkDeadlineAt) {
        clearTimeout(this.checkTimer);
        this.checkDeadlineAt = targetAt;
        this.checkTimer = setTimeout(() => {
          this.checkTimer = null;
          this.checkDeadlineAt = null;
          this.checkId = null;
          this.checkAliveCallbacks = [];
          if (this.socket === socket) this.replaceOnResume();
        }, Math.max(0, targetAt - this.now()));
      }
      return;
    }
    // Only the answer to this ping proves the socket alive. A phone that wakes up can still be handed frames the old
    // socket took in before it died, which say nothing about whether it is alive now.
    this.checkId = `check-${this.nextCheck++}`;
    this.ping(this.checkId);
    this.checkDeadlineAt = targetAt;
    this.checkTimer = setTimeout(() => {
      this.checkTimer = null;
      this.checkDeadlineAt = null;
      this.checkId = null;
      this.checkAliveCallbacks = [];
      if (this.socket === socket) this.replaceOnResume();
    }, deadline);
  }

  close(): void {
    this.closed = true;
    this.clearTimers();
    this.detach();
    this.setStatus("offline");
    // No socket will ever answer these, and what waits on them would wait forever.
    const waiting = [...this.inFlight.values()];
    this.inFlight.clear();
    this.queued = [];
    for (const entry of waiting) {
      // Closing is not a failure to a caller that never looks at the answer.
      entry.answer?.catch(() => undefined);
      entry.reject(new Error("Device disconnected."));
    }
  }

  private bodyParams(method: string, params: Record<string, unknown>): Record<string, unknown> {
    if (!needsCommandId(method) || params.commandId !== undefined) return params;
    return { ...params, commandId: crypto.randomUUID() };
  }

  private deliver(id: number): void {
    if (this.socket?.readyState === OPEN && this.status === "open") this.transmit(id);
    else this.queued.push(id);
  }

  private transmit(id: number): void {
    const entry = this.inFlight.get(id);
    if (!entry) return;
    this.sent.push(id);
    try {
      this.socket?.send(entry.body);
    } catch (error) {
      this.settle(id);
      entry.reject(error instanceof Error ? error : new Error(String(error)));
    }
  }

  private ping(id?: string): void {
    try {
      this.socket?.send(JSON.stringify({ jsonrpc: "2.0", id, method: "ping" }));
    } catch {
      // The silence check, or the deadline of the one asking, replaces a socket that cannot send.
    }
  }

  /** Takes a request out of the books, for its caller to hear how it went. */
  private settle(id: number): InFlight | undefined {
    const entry = this.inFlight.get(id);
    this.inFlight.delete(id);
    this.sent = this.sent.filter((sentId) => sentId !== id);
    return entry;
  }

  private open(connectTimeout = this.connectTimeout): void {
    // Only the first try is "connecting": the session list takes that as live, and would swap in a lost host's old list.
    if (this.status !== "connecting") this.setStatus("reconnecting");
    let socket: SocketLike;
    try {
      socket = this.createSocket(this.url);
    } catch {
      this.drop();
      return;
    }
    this.socket = socket;
    this.startedAt = Math.max(this.now(), this.heldUntil);
    this.armConnectTimer(socket, this.startedAt + connectTimeout - this.now());
    let opened = false;
    const onOpen = () => {
      if (opened || this.socket !== socket) return;
      opened = true;
      this.clearConnectTimer();
      this.attempt = 0;
      this.lastMessageAt = this.now();
      this.startPing();
      this.setStatus("open");
      this.flush();
    };
    socket.onopen = onOpen;
    socket.onmessage = (event) => {
      if (this.socket !== socket) return;
      this.lastMessageAt = this.now();
      this.receive(event.data);
    };
    socket.onerror = socket.onclose = () => {
      if (this.socket === socket) this.drop();
    };
    // An adopted early socket may have finished its handshake before Connection existed.
    if (socket.readyState === OPEN) onOpen();
  }

  private flush(): void {
    for (const id of this.queued.splice(0)) this.transmit(id);
  }

  private receive(raw: string): void {
    let message: unknown;
    try {
      message = JSON.parse(raw);
    } catch {
      return;
    }
    if (typeof message !== "object" || message === null) return;
    const frame = message as {
      id?: number | string | null;
      method?: string;
      params?: unknown;
      error?: { message?: string; data?: { code?: string } };
      result?: unknown;
    };
    if (frame.method) {
      for (const listener of this.eventListeners) listener(frame.method, frame.params);
      return;
    }
    if (this.checkId !== null && frame.id === this.checkId) {
      const callbacks = this.checkAliveCallbacks;
      this.clearCheck();
      for (const cb of callbacks) cb();
      return;
    }
    if (typeof frame.id !== "number") return;
    const entry = this.settle(frame.id);
    if (!entry) return;
    if (frame.error) {
      const code = frame.error.data?.code ?? "unknown";
      entry.reject(new RpcError(frame.error.message ?? "the host failed the request", code as ErrorCode));
      return;
    }
    entry.resolve(frame.result);
  }

  /** The socket went away: keep what was in flight for the next socket, and retry. */
  private drop(): void {
    this.clearConnectTimer();
    this.clearCheck();
    this.socket = null;
    this.stopPing();
    this.requeueSent();
    if (this.status === "open") this.lostAt = this.now();
    this.attempt += 1;
    const gone = this.attempt >= OFFLINE_AFTER && this.now() - this.lostAt >= OFFLINE_AFTER_MS;
    this.setStatus(gone ? "offline" : "reconnecting");
    this.scheduleRetry();
  }

  /** Closes the current socket without arming a retry: `connect()` opens the next one right away. */
  private detach(): void {
    this.clearConnectTimer();
    const socket = this.socket;
    this.socket = null;
    this.stopPing();
    if (!socket) return;
    if (socket.readyState === CONNECTING) this.heldUntil = this.now() + ABANDONED_HOLD_MS;
    // Detached first so the close does not come back as a drop on top of the retry loop.
    socket.onopen = null;
    socket.onmessage = null;
    socket.onclose = null;
    socket.onerror = null;
    try {
      socket.close();
    } catch {
      // A socket that is already closing throws; there is nothing left to close.
    }
    this.requeueSent();
  }

  /**
   * Puts the current socket's in-flight requests back at the front of the queue, in the order they were sent.
   * Requests made while the socket was down stay behind them, so a reconnect replays history in sequence.
   */
  private requeueSent(): void {
    const ids = this.sent;
    this.sent = [];
    for (const id of ids.slice().reverse()) {
      const entry = this.inFlight.get(id);
      if (entry?.method.startsWith("replicas.")) {
        // The next exchange starts with a fresh inventory. Never replay a stale batch after re-pairing.
        this.inFlight.delete(id);
        entry.reject(new Error("Device disconnected."));
      } else if (entry) {
        if (SOCKET_BOUND.has(entry.method)) entry.body = withoutCommandId(entry.body);
        this.queued.unshift(id);
      }
    }
  }

  private scheduleRetry(): void {
    if (this.closed) return;
    if (this.retryTimer !== null) clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (!this.closed) this.open();
    }, backoffMs(this.attempt));
  }

  private startPing(): void {
    this.stopPing();
    this.pingTimer = setInterval(() => {
      const limit = this.loadingConversation() ? Math.max(this.silenceLimit, LOADING_SILENCE_LIMIT) : this.silenceLimit;
      if (this.now() - this.lastMessageAt > limit) {
        this.detach();
        this.drop();
        return;
      }
      this.ping();
    }, this.pingEvery);
  }

  /** Whether this socket still owes a conversation it was asked for. */
  private loadingConversation(): boolean {
    return this.sent.some((id) => this.inFlight.get(id)?.method === "threads.get");
  }

  private stopPing(): void {
    if (this.pingTimer !== null) clearInterval(this.pingTimer);
    this.pingTimer = null;
  }

  private armConnectTimer(socket: SocketLike, timeoutMs: number): void {
    this.clearConnectTimer();
    this.connectDeadlineAt = this.now() + timeoutMs;
    this.connectTimer = setTimeout(() => {
      this.connectTimer = null;
      this.connectDeadlineAt = null;
      if (this.socket !== socket || socket.readyState === OPEN) return;
      this.detach();
      this.drop();
    }, timeoutMs);
  }

  private clearConnectTimer(): void {
    if (this.connectTimer !== null) clearTimeout(this.connectTimer);
    this.connectTimer = null;
    this.connectDeadlineAt = null;
  }

  private clearCheck(): void {
    if (this.checkTimer !== null) clearTimeout(this.checkTimer);
    this.checkTimer = null;
    this.checkDeadlineAt = null;
    this.checkId = null;
    this.checkAliveCallbacks = [];
  }

  private clearTimers(): void {
    this.stopPing();
    this.clearConnectTimer();
    this.clearCheck();
    if (this.retryTimer !== null) clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }

  private setStatus(status: ConnectionStatus): void {
    if (this.status === status) return;
    this.status = status;
    for (const listener of this.statusListeners) listener(status);
  }
}
