/**
 * What the shell needs to know about the sessions: which are working (for the tray and before quitting) and whether
 * closing the window keeps the app in the tray. It follows the host over its socket, as any client does.
 */
import type { Event } from "@/protocol/Event";
import type { ThreadStatus } from "@/protocol/ThreadStatus";
import type { UpdateState } from "@/protocol/UpdateState";

import { type Attention } from "./attention.ts";
import type { Connection } from "./host-process.ts";
import type { ShellUpdater } from "./update/updater.ts";

const RETRY_MS = 1_000;
const PROTOCOL_VERSION = 2;
/** How long a update.report waits for the host's answer before giving up and letting the install proceed. */
const REPORT_TIMEOUT_MS = 1_500;

interface Row {
  readonly id: string;
  readonly title: string;
  readonly status: ThreadStatus;
}

export interface HostState {
  /** The titles of the sessions that are working. */
  readonly working: readonly string[];
  readonly closeToTray: boolean;
  /** Whether sessions stopped by quitting or updating carry on at the next start. */
  readonly autoResumeOnStartup: boolean;
}

/** The part of the host's welcome and events the shell follows. */
export class HostMirror {
  readonly #rows = new Map<string, Row>();
  #closeToTray = true;
  #autoResumeOnStartup = false;
  /** The host's boot token and last event sequence from its welcome pair, advanced by events: a reconnect offers
   * both back so an unchanged host need not resend every thread. */
  #bootId: string | null = null;
  #seq: number | null = null;

  get bootId(): string | null {
    return this.#bootId;
  }

  get seq(): number | null {
    return this.#seq;
  }

  welcome(welcome: { threads: readonly Row[]; settings: unknown; seq?: unknown; bootId?: unknown; threadsUnchanged?: unknown }): void {
    // An unchanged welcome omits the threads: the rows already held are the host's rows, so they stand.
    if (welcome.threadsUnchanged !== true) {
      this.#rows.clear();
      for (const row of welcome.threads) this.#rows.set(row.id, row);
    }
    if (typeof welcome.bootId === "string" && welcome.bootId !== "") {
      this.#bootId = welcome.bootId;
      if (typeof welcome.seq === "number") this.#seq = welcome.seq;
    } else if (typeof welcome.seq === "number" && this.#bootId === null) {
      this.#seq = welcome.seq;
    }
    this.#settings(welcome.settings);
  }

  /** Whether the event changed anything the shell shows. */
  event(event: Event): boolean {
    const seq = (event as { seq?: unknown }).seq;
    if (typeof seq === "number" && (this.#seq === null || seq >= this.#seq)) this.#seq = seq;
    if (event.type === "thread") {
      const prev = this.#rows.get(event.thread.id);
      this.#rows.set(event.thread.id, event.thread);
      const busy = (status: string | undefined) => status === "working" || status === "needsYou" || status === "starting";
      const wasBusy = busy(prev?.status);
      const isBusy = busy(event.thread.status);
      return wasBusy !== isBusy || (isBusy && prev?.title !== event.thread.title);
    }
    if (event.type === "threadRemoved") {
      const prev = this.#rows.get(event.id);
      this.#rows.delete(event.id);
      return prev !== undefined && (prev.status === "working" || prev.status === "needsYou" || prev.status === "starting");
    }
    if (event.type === "settings") {
      const prevClose = this.#closeToTray;
      const prevResume = this.#autoResumeOnStartup;
      this.#settings(event.settings);
      return prevClose !== this.#closeToTray || prevResume !== this.#autoResumeOnStartup;
    }
    return false;
  }

  #settings(settings: unknown): void {
    if (typeof settings !== "object" || settings === null) return;
    const known = settings as { close_to_tray?: unknown; auto_resume_on_startup?: unknown };
    this.#closeToTray = known.close_to_tray !== false;
    this.#autoResumeOnStartup = known.auto_resume_on_startup === true;
  }

  get state(): HostState {
    const working = [...this.#rows.values()]
      .filter((row) => row.status === "working" || row.status === "needsYou" || row.status === "starting")
      .map((row) => row.title);
    return { working, closeToTray: this.#closeToTray, autoResumeOnStartup: this.#autoResumeOnStartup };
  }
}

/** Follows the host at `connection` until the returned function is called, connecting again when the socket drops.
 * With `attention`, the shell also reports `host.visibility` on each socket and on every change, so the host routes
 * notices to the desktop or the phone by whether the user is at the computer. With `updates`, the shell reports its
 * update state on each socket and on every change, and answers the host's `updateCommand` events. `openSocket` is the
 * seam a test uses. */
export function followHost(
  connection: Connection,
  changed: (state: HostState) => void,
  attention?: Attention,
  openSocket: (url: URL) => WebSocket = (url) => new WebSocket(url),
  updates?: ShellUpdater,
): () => void {
  const mirror = new HostMirror();
  let socket: WebSocket | null = null;
  let retry: NodeJS.Timeout | null = null;
  let stopped = false;
  let unlistened: (() => void) | null = null;
  let unsubscribedUpdates: (() => void) | null = null;

  const open = () => {
    const url = new URL(connection.url);
    url.searchParams.set("protocol", String(PROTOCOL_VERSION));
    url.searchParams.set("token", connection.token);
    const opened = openSocket(url);
    socket = opened;
    let id = 0;
    let asked = 0;
    const pending = new Map<number, (error?: Error) => void>();
    const hello = (force = false) => {
      asked = ++id;
      // On a reconnect, offer the boot token and sequence already tracked: an unchanged host answers with no thread
      // list to re-hydrate, and the mirror keeps the rows it holds. A forced resync asks for the whole welcome, since
      // events may have been dropped even when the sequence matches.
      const conditional =
        !force && mirror.bootId !== null && mirror.seq !== null ? { ifBootId: mirror.bootId, ifSeq: mirror.seq } : {};
      const params = { clientKind: "desktop", clientId: "shell", deviceName: "m4code shell", protocolVersion: PROTOCOL_VERSION, ...conditional };
      opened.send(JSON.stringify({ jsonrpc: "2.0", id: asked, method: "host.hello", params }));
    };
    // A new socket starts with no presence on the host, so each one says the attention again.
    const report = () => {
      if (attention === undefined || opened.readyState !== WebSocket.OPEN) return;
      opened.send(JSON.stringify({ jsonrpc: "2.0", id: ++id, method: "host.visibility", params: attention.current() }));
    };
    const sendUpdateReport = (params: { state: UpdateState; replyTo?: string; replyError?: string | null }): void => {
      if (opened.readyState !== WebSocket.OPEN) return;
      opened.send(JSON.stringify({ jsonrpc: "2.0", id: ++id, method: "update.report", params }));
    };
    /**
     * Sends `update.report` and resolves only once the host answers cleanly. Fails closed: rejects when the socket is
     * not open, when it closes before the answer, when the answer carries a JSON-RPC error, and on timeout. On success
     * it yields one macrotask so the host flushes its reply before the install stops it.
     */
    const reportAndWait = (params: { state: UpdateState; replyTo?: string; replyError?: string | null }, timeoutMs = REPORT_TIMEOUT_MS): Promise<void> => {
      if (opened.readyState !== WebSocket.OPEN) return Promise.reject(new Error("The host socket is not open."));
      const requestId = ++id;
      return new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(requestId);
          reject(new Error("The host did not answer the update report in time."));
        }, timeoutMs);
        pending.set(requestId, (error?: Error) => {
          clearTimeout(timer);
          if (error !== undefined) {
            reject(error);
          } else {
            setImmediate(() => resolve());
          }
        });
        opened.send(JSON.stringify({ jsonrpc: "2.0", id: requestId, method: "update.report", params }));
      });
    };
    const handleUpdateCommand = async (command: "check" | "install" | "cancel", requestId: string): Promise<void> => {
      if (updates === undefined) return;
      if (command === "check") {
        try {
          const state = await updates.check();
          sendUpdateReport({ state, replyTo: requestId });
        } catch (error) {
          sendUpdateReport({
            state: updates.current(),
            replyTo: requestId,
            replyError: error instanceof Error ? error.message : String(error),
          });
        }
        return;
      }
      if (command === "cancel") {
        sendUpdateReport({ state: updates.cancel(), replyTo: requestId });
        return;
      }
      // command === "install"
      let hookCalled = false;
      try {
        const state = await updates.install(async (installingState) => {
          hookCalled = true;
          await reportAndWait({ state: installingState, replyTo: requestId });
        });
        // The hook already acknowledged when the install started; a deferred or already-running install has not.
        if (!hookCalled) sendUpdateReport({ state, replyTo: requestId });
      } catch (error) {
        sendUpdateReport({
          state: updates.current(),
          replyTo: requestId,
          replyError: error instanceof Error ? error.message : String(error),
        });
      }
    };
    opened.addEventListener("open", () => {
      hello();
      report();
      if (updates !== undefined) {
        sendUpdateReport({ state: updates.current() });
        updates.setBeforeInstall((state) => reportAndWait({ state }));
        unsubscribedUpdates = updates.onChange((state) => sendUpdateReport({ state }));
      }
      unlistened = attention?.onChange(report) ?? null;
    });
    opened.addEventListener("message", ({ data }) => {
      const message = JSON.parse(String(data)) as {
        id?: number;
        method?: string;
        result?: unknown;
        error?: unknown;
        params?: unknown;
      };
      // An answer to a update.report that is waiting for it.
      if (message.id !== undefined && pending.has(message.id)) {
        const done = pending.get(message.id)!;
        pending.delete(message.id);
        if (message.error !== undefined && message.error !== null) {
          const rpcError = message.error as { message?: unknown };
          const text =
            typeof rpcError === "object" && rpcError !== null && typeof rpcError.message === "string"
              ? rpcError.message
              : typeof message.error === "string"
                ? message.error
                : JSON.stringify(message.error);
          done(new Error(text));
        } else {
          done();
        }
        return;
      }
      if (message.method === "resync") return hello(true);
      if (message.method === "event") {
        const event = message.params as Event;
        if (event?.type === "updateCommand") {
          // Validate at the boundary: never trust the command string or requestId from the wire.
          const raw = event as unknown as { command?: unknown; requestId?: unknown };
          const requestId = typeof raw.requestId === "string" && raw.requestId !== "" ? raw.requestId : null;
          if (requestId === null || updates === undefined) return;
          if (raw.command === "check" || raw.command === "install" || raw.command === "cancel") {
            return void handleUpdateCommand(raw.command, requestId);
          }
          // Unknown command: reject without mutating any state.
          sendUpdateReport({ state: updates.current(), replyTo: requestId, replyError: "Unknown update command." });
          return;
        }
        if (mirror.event(event)) {
          changed(mirror.state);
          updates?.onHostState(mirror.state);
        }
      } else if (message.id === asked && message.result !== undefined) {
        mirror.welcome(message.result as { threads: readonly Row[]; settings: unknown });
        changed(mirror.state);
        updates?.onHostState(mirror.state);
      }
    });
    opened.addEventListener("error", () => undefined);
    opened.addEventListener("close", () => {
      unlistened?.();
      unlistened = null;
      unsubscribedUpdates?.();
      unsubscribedUpdates = null;
      updates?.setBeforeInstall(null);
      for (const done of pending.values()) done(new Error("The host socket closed before answering."));
      pending.clear();
      if (!stopped) retry = setTimeout(open, RETRY_MS);
    });
  };
  open();

  return () => {
    stopped = true;
    unlistened?.();
    unsubscribedUpdates?.();
    if (retry !== null) clearTimeout(retry);
    socket?.close();
  };
}
