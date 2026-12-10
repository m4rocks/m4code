import { create } from "zustand";

import { httpBase } from "./upload";

/**
 * Saved remote desktop hosts that this client (web or desktop) connects to simultaneously over Tailscale or LAN.
 *
 * - On web, there is no local host: the app stays gated on the connect screen until at least one desktop is paired.
 * - On desktop, the local in-process host is always connected alongside every saved remote desktop here.
 */

export interface SavedHost {
  /** Stable identifier (the host's `environmentId` when returned, else its normalized `wsUrl`). */
  id: string;
  /** Human-readable label shown for sessions and pickers (the remote machine's hostName or address). */
  name: string;
  /** Normalized WebSocket endpoint, e.g. `ws://100.64.0.5:8734/ws` or `wss://mac.tailnet.ts.net/ws`. */
  url: string;
  /** Bearer token minted by `POST /pair`. */
  token: string;
}

const STORAGE_KEY = "m4code.hosts";

interface StoredHosts {
  hosts: SavedHost[];
  dismissedPeerIds?: string[];
}

const LOOPBACK_OR_LAN_HOST =
  /^(localhost|127\.\d+\.\d+\.\d+|100\.\d+\.\d+\.\d+|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+|\[::1\]|::1|[^/]+\.local)(:\d+)?$|^[^/]+\.ts\.net:\d+$/i;

/**
 * Normalizes a user-entered desktop address (`100.64.0.5:8734`, `my-mac.tailnet.ts.net`, `http://...`, `wss://...`)
 * into its HTTP base URL and WebSocket URL (`/ws`). Returns `null` when invalid.
 */
export function normalizeHostUrl(raw: string): { httpBaseUrl: string; wsUrl: string; displayHost: string } | null {
  const trimmed = raw.trim().replace(/^\/+/, "");
  if (!trimmed) return null;

  const hasScheme = /^[a-zA-Z][a-zA-Z\d+-]*:\/\//.test(trimmed);
  const defaultScheme = LOOPBACK_OR_LAN_HOST.test(trimmed.split("/")[0] ?? "") ? "http://" : "https://";
  let parsed: URL;
  try {
    parsed = new URL(hasScheme ? trimmed : `${defaultScheme}${trimmed}`);
  } catch {
    return null;
  }

  if (!["http:", "https:", "ws:", "wss:"].includes(parsed.protocol) || !parsed.host) {
    return null;
  }

  const secure = parsed.protocol === "https:" || parsed.protocol === "wss:";
  const httpBaseUrl = `${secure ? "https" : "http"}://${parsed.host}`;
  const wsUrl = `${secure ? "wss" : "ws"}://${parsed.host}/ws`;
  return { httpBaseUrl, wsUrl, displayHost: parsed.host };
}

/** The name a desktop's window pairs under when it connects to a linked peer's host. */
export function desktopLinkName(hostName: string): string {
  return `m4code Desktop (${hostName})`;
}

/**
 * The host a device stands for when it is one desktop's link to another rather than a client of its own: the token a
 * peer host calls back with (`Peer · <host>`, minted in `peers.rs`) or the other desktop's window
 * (`desktopLinkName`). Null for any other device.
 */
export function linkedHostName(deviceName: string): string | null {
  const name = deviceName.trim();
  const match = /^Peer · (.+)$/.exec(name) ?? /^m4code Desktop \((.+)\)$/.exec(name);
  return match ? match[1]!.trim() : null;
}

/** Formats a stored `ws://` / `wss://` URL as a concise `host:port` label. */
export function displayHostAddress(wsUrl: string): string {
  try {
    return new URL(httpBase(wsUrl)).host;
  } catch {
    return wsUrl;
  }
}

/** Reads `?host=...&code=...` from a hosted pairing link (or deep link), if present. */
export function readHostedPairingParams(href: string = location.href): { host: string; code: string } | null {
  try {
    const url = new URL(href);
    const host = url.searchParams.get("host")?.trim() ?? "";
    const code = (url.searchParams.get("code") ?? "").replace(/\D/g, "").slice(0, 6);
    if (!host) return null;
    return { host, code };
  } catch {
    return null;
  }
}

function load(): { hosts: SavedHost[]; dismissedPeerIds: string[] } {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { hosts: [], dismissedPeerIds: [] };
    const parsed = JSON.parse(raw) as Partial<StoredHosts>;
    const hosts = Array.isArray(parsed.hosts)
      ? parsed.hosts.filter(
          (entry): entry is SavedHost =>
            typeof entry?.id === "string" &&
            typeof entry?.name === "string" &&
            typeof entry?.url === "string" &&
            typeof entry?.token === "string" &&
            entry.url.length > 0 &&
            entry.token.length > 0,
        )
      : [];
    const dismissedPeerIds = Array.isArray(parsed.dismissedPeerIds)
      ? parsed.dismissedPeerIds.filter((id): id is string => typeof id === "string" && id.length > 0)
      : [];
    return { hosts, dismissedPeerIds };
  } catch {
    return { hosts: [], dismissedPeerIds: [] };
  }
}

function persist(state: { hosts: SavedHost[]; dismissedPeerIds: string[] }): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Private browsing or blocked storage: keep in memory for this session.
  }
}

export interface HostsState {
  hosts: SavedHost[];
  dismissedPeerIds: string[];

  addHost: (host: SavedHost) => void;
  removeHost: (id: string, dismiss?: boolean) => void;
  hasHost: (id: string) => boolean;
  undismissPeer: (id: string) => void;
}

export const useHosts = create<HostsState>()((set, get) => {
  const initial = load();
  const update = (next: { hosts: SavedHost[]; dismissedPeerIds: string[] }) => {
    set(next);
    persist(next);
  };

  return {
    hosts: initial.hosts,
    dismissedPeerIds: initial.dismissedPeerIds,

    addHost: (host) => {
      const rest = get().hosts.filter((entry) => entry.id !== host.id && entry.url !== host.url);
      const hosts = [...rest, host];
      const dismissedPeerIds = get().dismissedPeerIds.filter((id) => id !== host.id);
      update({ hosts, dismissedPeerIds });
    },

    removeHost: (id, dismiss = false) => {
      const hosts = get().hosts.filter((entry) => entry.id !== id);
      const current = get().dismissedPeerIds;
      const dismissedPeerIds = dismiss && !current.includes(id) ? [...current, id] : current;
      update({ hosts, dismissedPeerIds });
    },

    hasHost: (id) => get().hosts.some((entry) => entry.id === id),

    undismissPeer: (id) => {
      const dismissedPeerIds = get().dismissedPeerIds.filter((entry) => entry !== id);
      update({ hosts: get().hosts, dismissedPeerIds });
    },
  };
});
