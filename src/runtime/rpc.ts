import type { ErrorCode } from "@/protocol/ErrorCode";

/**
 * The transport: one WebSocket speaking JSON-RPC 2.0 to the host (see `src-tauri/src/host/CONTRACT.md`).
 *
 * Requests in flight or made while the socket is down are kept and sent when it comes back: mutating
 * methods carry a `commandId`, so the host replays the first result instead of running the command twice.
 */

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
  readonly rpcCode: number;

  constructor(message: string, code: ErrorCode | "unknown", rpcCode: number) {
    super(message);
    this.name = "RpcError";
    this.code = code;
    this.rpcCode = rpcCode;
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
];

export function isMutating(method: string): boolean {
  const dot = method.indexOf(".");
  const verb = dot === -1 ? method : method.slice(dot + 1);
  return !READ_VERBS.some((read) => verb === read || verb.startsWith(read));
}

const OPEN = 1;
const BACKOFF_START = 250;
const BACKOFF_MAX = 8_000;
const PING_EVERY = 20_000;
const SILENCE_LIMIT = 45_000;
/** Failed attempts after which the status reads `offline` instead of `reconnecting`. Still retrying. */
const OFFLINE_AFTER = 3;

export interface ConnectionOptions {
  url: string;
  token?: string | null;
  /** Injectable for tests. */
  createSocket?: (url: string) => SocketLike;
  pingEvery?: number;
  silenceLimit?: number;
  /** Injectable for tests. */
  now?: () => number;
}

interface InFlight {
  body: string;
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

function withToken(url: string, token: string | null | undefined): string {
  if (!token) return url;
  const separator = url.includes("?") ? "&" : "?";
  return `${url}${separator}token=${encodeURIComponent(token)}`;
}

function backoffMs(attempt: number): number {
  const base = Math.min(BACKOFF_START * 2 ** Math.max(attempt - 1, 0), BACKOFF_MAX);
  return Math.round(base * (0.8 + Math.random() * 0.4));
}

export class Connection {
  private readonly url: string;
  private readonly createSocket: (url: string) => SocketLike;
  private readonly pingEvery: number;
  private readonly silenceLimit: number;
  private readonly now: () => number;

  private socket: SocketLike | null = null;
  private status: ConnectionStatus = "connecting";
  private attempt = 0;
  private nextId = 1;
  private closed = false;
  private lastMessageAt = 0;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;

  private readonly inFlight = new Map<number, InFlight>();
  /** Ids sent on the current socket, in send order, so a drop can requeue them. */
  private sent: number[] = [];
  private readonly queued: string[] = [];

  private readonly statusListeners = new Set<(status: ConnectionStatus) => void>();
  private readonly eventListeners = new Set<(method: string, params: unknown) => void>();

  constructor(options: ConnectionOptions) {
    this.url = withToken(options.url, options.token);
    this.createSocket =
      options.createSocket ??
      ((url) => {
        const socket = new WebSocket(url);
        return socket as unknown as SocketLike;
      });
    this.pingEvery = options.pingEvery ?? PING_EVERY;
    this.silenceLimit = options.silenceLimit ?? SILENCE_LIMIT;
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

  connect(): void {
    this.closed = false;
    this.attempt = 0;
    this.open();
  }

  /** Sends a request. While the socket is down it is queued and sent once the socket opens. */
  request<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const id = this.nextId++;
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      params: this.bodyParams(method, params),
    });
    return new Promise<T>((resolve, reject) => {
      this.inFlight.set(id, {
        body,
        method,
        resolve: resolve as (value: unknown) => void,
        reject,
      });
      this.deliver(id);
    });
  }

  close(): void {
    this.closed = true;
    this.clearTimers();
    this.socket?.close();
    this.socket = null;
    this.setStatus("offline");
  }

  private bodyParams(method: string, params: Record<string, unknown>): Record<string, unknown> {
    if (!isMutating(method) || params.commandId !== undefined) return params;
    return { ...params, commandId: crypto.randomUUID() };
  }

  private deliver(id: number): void {
    const entry = this.inFlight.get(id);
    if (!entry) return;
    if (this.socket && this.socket.readyState === OPEN && this.status === "open") {
      this.sent.push(id);
      this.send(entry.body);
    } else {
      this.queued.push(entry.body);
    }
  }

  private send(body: string): void {
    try {
      this.socket?.send(body);
    } catch (error) {
      this.fail(body, error);
    }
  }

  private fail(body: string, error: unknown): void {
    const shift = this.queued.indexOf(body);
    if (shift !== -1) this.queued.splice(shift, 1);
    for (const [id, entry] of this.inFlight) {
      if (entry.body !== body) continue;
      this.inFlight.delete(id);
      this.sent = this.sent.filter((sentId) => sentId !== id);
      entry.reject(error instanceof Error ? error : new Error(String(error)));
      return;
    }
  }

  private open(): void {
    this.setStatus(this.attempt === 0 && this.status !== "open" ? "connecting" : "reconnecting");
    let socket: SocketLike;
    try {
      socket = this.createSocket(this.url);
    } catch {
      this.scheduleRetry();
      return;
    }
    this.socket = socket;
    socket.onopen = () => {
      if (this.socket !== socket) return;
      this.attempt = 0;
      this.lastMessageAt = this.now();
      this.startPing();
      this.setStatus("open");
      this.flush();
    };
    socket.onmessage = (event) => {
      if (this.socket !== socket) return;
      this.lastMessageAt = this.now();
      this.receive(event.data);
    };
    socket.onerror = () => {
      if (this.socket !== socket) return;
      this.drop();
    };
    socket.onclose = () => {
      if (this.socket !== socket) return;
      this.drop();
    };
  }

  private flush(): void {
    const bodies = this.queued.splice(0, this.queued.length);
    for (const body of bodies) {
      const id = this.idOf(body);
      if (id !== null) this.sent.push(id);
      this.send(body);
    }
  }

  private idOf(body: string): number | null {
    try {
      const parsed = JSON.parse(body) as { id?: number };
      return typeof parsed.id === "number" ? parsed.id : null;
    } catch {
      return null;
    }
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
      id?: number;
      method?: string;
      params?: unknown;
      error?: { code?: number; message?: string; data?: { code?: string } };
      result?: unknown;
    };
    if (frame.method) {
      for (const listener of this.eventListeners) listener(frame.method, frame.params);
      return;
    }
    if (typeof frame.id !== "number") return;
    const entry = this.inFlight.get(frame.id);
    if (!entry) return;
    this.inFlight.delete(frame.id);
    this.sent = this.sent.filter((id) => id !== frame.id);
    if (frame.error) {
      const code = frame.error.data?.code ?? "unknown";
      entry.reject(
        new RpcError(frame.error.message ?? "the host failed the request", code as ErrorCode, frame.error.code ?? 0),
      );
      return;
    }
    entry.resolve(frame.result);
  }

  /** The socket went away: keep what was in flight for the next socket, and retry. */
  private drop(): void {
    this.socket = null;
    this.stopPing();
    const ids = this.sent;
    this.sent = [];
    for (const id of ids) {
      const entry = this.inFlight.get(id);
      if (entry) this.queued.unshift(entry.body);
    }
    this.attempt += 1;
    this.setStatus(this.attempt >= OFFLINE_AFTER ? "offline" : "reconnecting");
    this.scheduleRetry();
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
      if (this.now() - this.lastMessageAt > this.silenceLimit) {
        const dead = this.socket;
        this.socket = null;
        dead?.close();
        this.drop();
        return;
      }
      this.send(JSON.stringify({ jsonrpc: "2.0", method: "ping" }));
    }, this.pingEvery);
  }

  private stopPing(): void {
    if (this.pingTimer !== null) clearInterval(this.pingTimer);
    this.pingTimer = null;
  }

  private clearTimers(): void {
    this.stopPing();
    if (this.retryTimer !== null) clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }

  private setStatus(status: ConnectionStatus): void {
    if (this.status === status) return;
    this.status = status;
    for (const listener of this.statusListeners) listener(status);
  }
}
