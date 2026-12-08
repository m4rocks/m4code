import { getPlatform, type Platform } from "@/platform";
import type { Event } from "@/protocol/Event";
import type { NotifyKind } from "@/protocol/NotifyKind";

import { api, setConnection } from "./api";
import { Connection } from "./rpc";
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

export function currentRuntime(): Runtime | null {
  return running;
}

function deviceName(platform: Platform): string {
  const label = platform.platformName === "web" ? "browser" : platform.platformName;
  const name = label.charAt(0).toUpperCase() + label.slice(1);
  return platform.kind === "mobile" ? `${name} phone` : `${name} ${platform.kind}`;
}

async function resubscribe(platform: Platform): Promise<void> {
  const store = useAppStore.getState();
  const welcome = await api.hello({
    clientKind: platform.kind,
    deviceName: deviceName(platform),
  });
  store.applyWelcome(welcome);
  const open = [...useAppStore.getState().openThreads];
  await Promise.all(
    open.map(async (id) => {
      try {
        const detail = await api.getThread(id);
        useAppStore.getState().setDetails(id, detail);
      } catch {
        useAppStore.getState().closeThread(id);
      }
    }),
  );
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

  const store = useAppStore.getState();
  store.setStatus(connection.getStatus());

  connection.onStatus((status) => {
    useAppStore.getState().setStatus(status);
    if (status !== "open") return;
    resubscribe(platform).catch((error: unknown) => {
      console.error("host.hello failed", error);
    });
  });

  connection.onEvent((method, params) => {
    if (method !== "event") return;
    const event = params as Event;
    useAppStore.getState().applyEvent(event);
    if (event.type === "notify") notify(platform, event.title, event.body, event.kind);
  });

  connection.connect();

  running = {
    connection,
    platform,
    stop: () => {
      connection.close();
      setConnection(null);
      running = null;
    },
  };
  return running;
}

function notify(platform: Platform, title: string, body: string, kind: NotifyKind): void {
  if (kind === "info") return;
  platform.notify(title, body).catch(() => {
    // A refused notification must never take the app down.
  });
}
