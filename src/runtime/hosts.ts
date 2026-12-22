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

const LOOPBACK_HOST = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\]|::1)$/i;
const TAILSCALE_IPV4 = /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d+\.\d+$/;
const TAILSCALE_IPV6 = /^\[?fd7a:115c:a1e0:/i;
const TAILSCALE_DNS = /^[^/\s]+\.ts\.net$/i;

/** Whether a hostname (without port) is on a Tailscale network (`*.ts.net`, `100.64.0.0/10`, `fd7a:115c:a1e0::/48`). */
export function isTailscaleHost(hostname: string): boolean {
  const bare = hostname.trim().toLowerCase();
  return TAILSCALE_DNS.test(bare) || TAILSCALE_IPV4.test(bare) || TAILSCALE_IPV6.test(bare);
}

/** An address with or without its scheme, which counts as HTTPS when left out. Throws on what is no address. */
function parseAddress(address: string): URL {
  return new URL(/^[a-z][a-z\d+-]*:\/\//i.test(address) ? address : `https://${address}`);
}

/** Whether a hostname (without port) is loopback (`localhost`, `127.0.0.0/8`, `::1`). */
export function isLoopbackHost(hostname: string): boolean {
  return LOOPBACK_HOST.test(hostname.trim().toLowerCase());
}

/** The port every host serves Tailscale HTTPS on (`tailscale serve --https=8734`), so a typed name needs none. */
export const TAILNET_PORT = 8734;

/** The tailnet's MagicDNS suffix (`tailnet-name.ts.net`) from a host address on it, or null. */
export function tailnetOf(address: string | null | undefined): string | null {
  if (!address) return null;
  try {
    const hostname = parseAddress(address).hostname;
    return /^[^.]+\.(.+\.ts\.net)$/i.exec(hostname)?.[1]?.toLowerCase() ?? null;
  } catch {
    return null;
  }
}

/**
 * Normalizes a user-entered desktop address into its HTTP base URL and WebSocket URL (`/ws`). Takes a bare machine
 * name (`buzzard`, given the `tailnet` suffix), a MagicDNS name (`my-mac.tailnet.ts.net`, on `TAILNET_PORT` unless a
 * port is typed), a Tailnet IP (`100.64.0.5:8734`) or a full `https://` / `wss://` URL. Restricted to Tailscale (plus
 * loopback for local development and tests). Returns `null` when invalid or outside Tailscale.
 */
export function normalizeHostUrl(
  raw: string,
  tailnet: string | null = null,
): { httpBaseUrl: string; wsUrl: string; displayHost: string } | null {
  const trimmed = raw.trim().replace(/^\/+/, "");
  if (!trimmed) return null;

  const scheme = /^([a-zA-Z][a-zA-Z\d+-]*):\/\//.exec(trimmed)?.[1]?.toLowerCase() ?? null;
  let authority = (scheme === null ? trimmed : trimmed.slice(scheme.length + 3)).split("/")[0] ?? "";
  if (tailnet !== null && /^[a-z\d-]+(:\d+)?$/i.test(authority) && !/^localhost(:|$)/i.test(authority)) {
    authority = authority.replace(/^[^:]+/, (name) => `${name}.${tailnet}`);
  }
  const hasPort = authority.startsWith("[")
    ? /\]:\d+$/.test(authority)
    : /:\d+$/.test(authority) && authority.indexOf(":") === authority.lastIndexOf(":");
  const hostname = hasPort ? authority.replace(/:\d+$/, "") : authority;
  const magicDns = TAILSCALE_DNS.test(hostname);
  const tailscaleIp = TAILSCALE_IPV4.test(hostname) || TAILSCALE_IPV6.test(hostname);
  // m4code never serves on 80 or 443, so a Tailscale host without a port means the host's own port.
  if ((magicDns || tailscaleIp) && !hasPort) {
    const hostPart = TAILSCALE_IPV6.test(hostname) && !hostname.startsWith("[") ? `[${hostname}]` : authority;
    authority = `${hostPart}:${TAILNET_PORT}`;
  }
  let parsed: URL;
  try {
    parsed = new URL(`${scheme ?? (magicDns ? "https" : "http")}://${authority}`);
  } catch {
    return null;
  }

  if (!["http:", "https:", "ws:", "wss:"].includes(parsed.protocol) || !parsed.host) {
    return null;
  }

  if (!isTailscaleHost(parsed.hostname) && !isLoopbackHost(parsed.hostname)) {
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

/** Whether this page may open a host's socket: an HTTPS page cannot open a plain one, except on loopback. */
export function pageCanReach(wsUrl: string): boolean {
  if (typeof location === "undefined" || location.protocol !== "https:") return true;
  try {
    const url = new URL(wsUrl);
    return url.protocol === "wss:" || isLoopbackHost(url.hostname);
  } catch {
    return false;
  }
}

/** The socket URL of a host's advertised address, when this page may open it; else null. */
export function reachableSocketUrl(address: string): string | null {
  const wsUrl = normalizeHostUrl(address)?.wsUrl ?? null;
  return wsUrl !== null && pageCanReach(wsUrl) ? wsUrl : null;
}

/** Formats a stored `ws://` / `wss://` URL as a concise `host:port` label. */
export function displayHostAddress(wsUrl: string): string {
  try {
    return new URL(httpBase(wsUrl)).host;
  } catch {
    return wsUrl;
  }
}

/**
 * How the app names a desktop by its address: a MagicDNS address is its machine name (`buzzard`), with the port only
 * when it is not `TAILNET_PORT`, since typing that name back reaches the same host. Any other address stays `host:port`.
 */
export function machineLabel(address: string): string {
  try {
    const url = parseAddress(address);
    if (!TAILSCALE_DNS.test(url.hostname)) return url.host;
    const port = url.port && Number(url.port) !== TAILNET_PORT ? `:${url.port}` : "";
    return `${url.hostname.split(".")[0]}${port}`;
  } catch {
    return address;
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

    undismissPeer: (id) => {
      const dismissedPeerIds = get().dismissedPeerIds.filter((entry) => entry !== id);
      update({ hosts: get().hosts, dismissedPeerIds });
    },
  };
});

const CLIENT_ID_KEY = "m4code.clientId";
let memoryClientId: string | null = null;

/**
 * The id this client gives every host in `host.hello`, the same on each, so a map of the whole network draws a
 * browser paired with three desktops once rather than three times.
 */
export function clientId(): string {
  try {
    let id = localStorage.getItem(CLIENT_ID_KEY);
    if (!id) {
      id = crypto.randomUUID();
      localStorage.setItem(CLIENT_ID_KEY, id);
    }
    return id;
  } catch {
    // Blocked storage: one id for this page's life.
    memoryClientId ??= crypto.randomUUID();
    return memoryClientId;
  }
}

/** The token this client already holds on a host, by its id or its socket URL, so pairing again can give it up. */
export function savedHostToken(url: string, id?: string | null): string | undefined {
  return useHosts.getState().hosts.find((host) => host.url === url || (id != null && host.id === id))?.token;
}
