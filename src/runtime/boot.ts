import { getPlatform, type Platform } from "@/platform";
import type { Event } from "@/protocol/Event";
import type { NotifyKind } from "@/protocol/NotifyKind";

import { api, setConnection } from "./api";
import { loadThread, routeEvent } from "./details";
import { Connection } from "./rpc";
import { useSelection } from "./selection";
import { useAppStore } from "./store";

/**
 * Wires the transport to the store. The framework never talks to the socket directly: `startRuntime` runs once at
 * startup, and every later turn of the connection is handled here (hello, then re-fetch the open conversations).
 */

export interface Runtime {
  connection: Connection;
  platform: Platform;
  stop(): void;
}

let running: Runtime | null = null;
let starting: Promise<Runtime> | null = null;
/** One `host.hello` for however many turns and resyncs land together. */
let resyncing: Promise<void> | null = null;

export function currentRuntime(): Runtime | null {
  return running;
}

function deviceName(platform: Platform): string {
  const label = platform.platformName === "web" ? "browser" : platform.platformName;
  const name = label.charAt(0).toUpperCase() + label.slice(1);
  return platform.kind === "mobile" ? `${name} phone` : `${name} ${platform.kind}`;
}

/**
 * `host.hello` and one fetch per open conversation. Every turn of the connection and every `resync` notification
 * runs it: the host ties subscriptions to a socket, so what this client holds is rebuilt from the socket's start.
 */
function resync(platform: Platform): Promise<void> {
  resyncing ??= reload(platform).finally(() => {
    resyncing = null;
  });
  return resyncing;
}

async function reload(platform: Platform): Promise<void> {
  const welcome = await api.hello({
    clientKind: platform.kind,
    deviceName: deviceName(platform),
  });
  useAppStore.getState().applyWelcome(welcome);
  const open = [...useAppStore.getState().openThreads];
  // `refresh` because the host forgot these subscriptions with the socket, and `threads.get` is the subscribe.
  await Promise.all(open.map((id) => loadThread(id, { refresh: true })));
}

/** Starts the runtime once; later calls (React StrictMode mounts twice) return the same instance. */
export async function startRuntime(): Promise<Runtime> {
  if (running) return running;
  starting ??= start();
  return starting;
}

async function start(): Promise<Runtime> {
  const platform = await getPlatform();
  const { url, token } = await platform.connection();
  const connection = new Connection({ url, token });
  setConnection(connection);

  useAppStore.getState().setStatus(connection.getStatus());
  const detach = attachRuntime(platform, connection);
  connection.connect();

  running = {
    connection,
    platform,
    stop: () => {
      detach();
      connection.close();
      setConnection(null);
      running = null;
    },
  };
  return running;
}

/**
 * Everything one connection does to the store, separated from `start` so a test can drive it with a socket of its
 * own. Returns the teardown.
 */
export function attachRuntime(platform: Platform, connection: Connection): () => void {
  const detachStatus = connection.onStatus((status) => {
    useAppStore.getState().setStatus(status);
    if (status !== "open") return;
    resync(platform).catch((error: unknown) => {
      console.error("host.hello failed", error);
    });
  });

  const detachEvents = connection.onEvent((method, params) => {
    // The host dropped events on this socket and says so: reload the workspace rather than keep a stale one.
    if (method === "resync") {
      resync(platform).catch((error: unknown) => {
        console.error("resync failed", error);
      });
      return;
    }
    if (method !== "event") return;
    receive(platform, params as Event);
  });

  return () => {
    detachStatus();
    detachEvents();
  };
}

function receive(platform: Platform, event: Event): void {
  routeEvent(event);
  if (event.type === "notify") notify(platform, event.title, event.body, event.kind);
  // Nothing is selected rather than a thread that no longer exists.
  if (event.type === "threadRemoved" && useSelection.getState().threadId === event.id) {
    useSelection.getState().select(null);
  }
}

function notify(platform: Platform, title: string, body: string, kind: NotifyKind): void {
  // The Tauri shell shows `notify` events itself while its window is unfocused; showing them here too doubles them.
  if (platform.kind === "desktop") return;
  if (kind === "info") return;
  platform.notify(title, body).catch(() => {
    // A refused notification must never take the app down.
  });
}
