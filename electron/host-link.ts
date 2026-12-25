/**
 * What the shell needs to know about the sessions: which are working (for the tray and before quitting) and whether
 * closing the window keeps the app in the tray. It follows the host over its socket, as any client does.
 */
import type { Event } from "@/protocol/Event";
import type { ThreadStatus } from "@/protocol/ThreadStatus";

import { type Attention } from "./attention.ts";
import type { Connection } from "./host-process.ts";

const RETRY_MS = 1_000;
const PROTOCOL_VERSION = 2;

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

  welcome(welcome: { threads: readonly Row[]; settings: unknown }): void {
    this.#rows.clear();
    for (const row of welcome.threads) this.#rows.set(row.id, row);
    this.#settings(welcome.settings);
  }

  /** Whether the event changed anything the shell shows. */
  event(event: Event): boolean {
    if (event.type === "thread") this.#rows.set(event.thread.id, event.thread);
    else if (event.type === "threadRemoved") this.#rows.delete(event.id);
    else if (event.type === "settings") this.#settings(event.settings);
    else return false;
    return true;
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
 * notices to the desktop or the phone by whether the user is at the computer. `openSocket` is the seam a test uses. */
export function followHost(
  connection: Connection,
  changed: (state: HostState) => void,
  attention?: Attention,
  openSocket: (url: URL) => WebSocket = (url) => new WebSocket(url),
): () => void {
  const mirror = new HostMirror();
  let socket: WebSocket | null = null;
  let retry: NodeJS.Timeout | null = null;
  let stopped = false;
  let unlistened: (() => void) | null = null;

  const open = () => {
    const url = new URL(connection.url);
    url.searchParams.set("protocol", String(PROTOCOL_VERSION));
    url.searchParams.set("token", connection.token);
    const opened = openSocket(url);
    socket = opened;
    let id = 0;
    let asked = 0;
    const hello = () => {
      asked = ++id;
      const params = { clientKind: "desktop", clientId: "shell", deviceName: "m4code shell", protocolVersion: PROTOCOL_VERSION };
      opened.send(JSON.stringify({ jsonrpc: "2.0", id: asked, method: "host.hello", params }));
    };
    // A new socket starts with no presence on the host, so each one says the attention again.
    const report = () => {
      if (attention === undefined || opened.readyState !== WebSocket.OPEN) return;
      opened.send(JSON.stringify({ jsonrpc: "2.0", id: ++id, method: "host.visibility", params: attention.current() }));
    };
    opened.addEventListener("open", () => {
      hello();
      report();
      unlistened = attention?.onChange(report) ?? null;
    });
    opened.addEventListener("message", ({ data }) => {
      const message = JSON.parse(String(data)) as { id?: number; method?: string; result?: never; params?: Event };
      if (message.method === "resync") return hello();
      if (message.method === "event") {
        if (mirror.event(message.params!)) changed(mirror.state);
      } else if (message.id === asked && message.result !== undefined) {
        mirror.welcome(message.result);
        changed(mirror.state);
      }
    });
    opened.addEventListener("error", () => undefined);
    opened.addEventListener("close", () => {
      unlistened?.();
      unlistened = null;
      if (!stopped) retry = setTimeout(open, RETRY_MS);
    });
  };
  open();

  return () => {
    stopped = true;
    unlistened?.();
    if (retry !== null) clearTimeout(retry);
    socket?.close();
  };
}
