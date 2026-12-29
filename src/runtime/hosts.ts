import { create } from "zustand";

import { readStoredJson, writeStored } from "@/lib/storage";
import type { NetworkAccess } from "@/protocol/NetworkMember";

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
  /** User-chosen display name; overrides `name` wherever the host is listed while it is non-empty. */
  alias?: string;
  /** Normalized WebSocket endpoint, e.g. `ws://100.64.0.5:8734/ws` or `wss://mac.tailnet.ts.net/ws`. */
  url: string;
  /** Bearer token minted by `POST /pair`. */
  token: string;
}

/** The name a host is listed under: its user-chosen alias when it has one, else its own name. */
export function displayHostName(host: { name: string; alias?: string }): string {
  const alias = host.alias?.trim();
  return alias ? alias : host.name;
}

const STORAGE_KEY = "m4code.hosts";

/** A computer waiting to be introduced to the network once both ends are connected. */
export interface PendingJoin {
  hostId: string;
  access: NetworkAccess;
  /** The computer whose network it was to join, when one was connected. Never another network's. */
  anchorId?: string;
}

interface StoredHosts {
  hosts: SavedHost[];
  dismissedPeerIds: string[];
  /** Those of `dismissedPeerIds` that signed this client out, rather than being disconnected here by the user. */
  revokedPeerIds: string[];
  /** Saved before this client was last paired by hand: one that signs it out may only mean the pairing before that. */
  renewableIds: string[];
  pendingJoins: PendingJoin[];
  /** Owners' own last peer lists: owner id -> hosts it named linked and not controlled. */
  vouched: Record<string, string[]>;
  /** Hosts this client is sure are controlled. */
  controlled: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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

/** What a user agent names itself by, most telling first: an Edge or Opera agent also says Chrome, and Chrome says Safari. */
const BROWSERS: [RegExp, string][] = [
  [/Edg\//, "Edge"],
  [/OPR\//, "Opera"],
  [/Firefox\//, "Firefox"],
  [/Chrome\//, "Chrome"],
  [/Safari\//, "Safari"],
];
const SYSTEMS: [RegExp, string][] = [
  [/iPhone/, "iPhone"],
  [/iPad/, "iPad"],
  [/Android/, "Android"],
  [/Macintosh|Mac OS X/, "macOS"],
  [/Windows/, "Windows"],
  [/CrOS/, "ChromeOS"],
  [/Linux/, "Linux"],
];

/** A device row the user recognises in Settings → Devices, from the browser's user agent. */
export function deviceNameFromUserAgent(agent: string): string {
  const named = (names: [RegExp, string][]) => names.find(([pattern]) => pattern.test(agent))?.[1];
  const system = named(SYSTEMS);
  return `${named(BROWSERS) ?? "Browser"}${system === undefined ? "" : ` on ${system}`}`;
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

function load(): StoredHosts {
  const parsed = readStoredJson(STORAGE_KEY) as Partial<StoredHosts> | null;
  return {
    hosts: Array.isArray(parsed?.hosts)
      ? parsed.hosts
          .filter(
            (entry) =>
              typeof entry?.id === "string" &&
              typeof entry.name === "string" &&
              typeof entry.url === "string" &&
              typeof entry.token === "string" &&
              entry.url.length > 0 &&
              entry.token.length > 0,
          )
          .map((entry) => ({
            id: entry.id,
            name: entry.name,
            url: entry.url,
            token: entry.token,
            ...(typeof entry.alias === "string" && entry.alias.trim() ? { alias: entry.alias } : {}),
          }))
      : [],
    dismissedPeerIds: Array.isArray(parsed?.dismissedPeerIds)
      ? parsed.dismissedPeerIds.filter((id) => typeof id === "string" && id.length > 0)
      : [],
    revokedPeerIds: Array.isArray(parsed?.revokedPeerIds)
      ? parsed.revokedPeerIds.filter((id) => typeof id === "string" && id.length > 0)
      : [],
    renewableIds: Array.isArray(parsed?.renewableIds)
      ? parsed.renewableIds.filter((id) => typeof id === "string" && id.length > 0)
      : [],
    pendingJoins: Array.isArray(parsed?.pendingJoins)
      ? parsed.pendingJoins.filter(
          (entry): entry is PendingJoin =>
            typeof entry?.hostId === "string" &&
            entry.hostId.length > 0 &&
            (entry.access === "full" || entry.access === "controlled") &&
            (entry.anchorId === undefined || typeof entry.anchorId === "string"),
        )
      : [],
    vouched: isRecord(parsed?.vouched)
      ? Object.fromEntries(
          Object.entries(parsed.vouched)
            .filter(([owner, list]) => owner.length > 0 && Array.isArray(list))
            .map(([owner, list]) => [
              owner,
              [...new Set((list as unknown[]).filter((id): id is string => typeof id === "string" && id.length > 0))],
            ]),
        )
      : {},
    controlled: Array.isArray(parsed?.controlled)
      ? [...new Set(parsed.controlled.filter((id): id is string => typeof id === "string" && id.length > 0))]
      : [],
  };
}

export interface HostsState extends StoredHosts {
  addHost: (host: SavedHost) => void;
  /** `revoked` is for a computer that signed this client out: pairing with the network again brings it back. */
  removeHost: (id: string, dismiss?: boolean | "revoked") => void;
  /** Sets a user-chosen display name; null or empty clears it so the host's own name shows again. */
  renameHost: (id: string, alias: string | null) => void;
  /**
   * Moves a saved host to a new address, normalized like a typed one (Tailscale and loopback only).
   * Throws when the address is invalid or the host is not saved here.
   */
  updateHostUrl: (id: string, rawUrl: string) => { httpBaseUrl: string; wsUrl: string; displayHost: string };
  /** This client was paired with `id` by hand: computers that signed it out earlier may be connected to again. */
  pairedByHand: (id: string) => void;
  undismissPeer: (id: string) => void;
  addPendingJoin: (join: PendingJoin) => void;
  removePendingJoin: (hostId: string) => void;
  setVouched: (ownerId: string, hostIds: readonly string[]) => void;
  clearVouched: (ownerId: string) => void;
  markControlled: (id: string) => void;
  uncontrol: (id: string) => void;
  /** A user decision: this computer is controlled. */
  settleControlled: (hostId: string) => void;
  /** A user decision: this computer is full. */
  settleFull: (hostId: string) => void;
  /** The user answered a question: the trusted host stays full and the other becomes controlled. */
  settleAccess: (trustedId: string, otherId: string) => void;
}

export const useHosts = create<HostsState>()((set, get) => {
  const update = (change: Partial<StoredHosts>) => {
    const { hosts, dismissedPeerIds, revokedPeerIds, renewableIds, pendingJoins, vouched, controlled } = get();
    const next: StoredHosts = { hosts, dismissedPeerIds, revokedPeerIds, renewableIds, pendingJoins, vouched, controlled, ...change };
    set(next);
    writeStored(STORAGE_KEY, JSON.stringify(next));
  };

  const addControlled = (id: string) => {
    if (get().controlled.includes(id) && !(id in get().vouched)) return;
    const controlled = get().controlled.includes(id) ? get().controlled : [...get().controlled, id];
    const vouched = { ...get().vouched };
    delete vouched[id];
    update({ controlled, vouched });
  };

  return {
    ...load(),

    addHost: (host) => {
      // A welcome refreshes the saved row; a user-chosen alias on it survives that refresh.
      const previous = get().hosts.find((entry) => entry.id === host.id);
      const alias = host.alias === undefined ? previous?.alias : host.alias;
      const rest = get().hosts.filter((entry) => entry.id !== host.id && entry.url !== host.url);
      const saved: SavedHost = alias === undefined ? host : { ...host, alias };
      const hosts = [...rest, saved];
      const dismissedPeerIds = get().dismissedPeerIds.filter((id) => id !== host.id);
      update({ hosts, dismissedPeerIds, revokedPeerIds: get().revokedPeerIds.filter((id) => id !== host.id), renewableIds: get().renewableIds.filter((id) => id !== host.id) });
    },

    renameHost: (id, alias) => {
      // Capped like the device names pairing accepts, so an alias cannot overflow the rows that list it.
      const trimmed = (alias ?? "").trim().slice(0, 60);
      const current = get().hosts.find((entry) => entry.id === id);
      if (current === undefined) return;
      const next = trimmed ? trimmed : undefined;
      if (current.alias === next) return;
      update({
        hosts: get().hosts.map((entry) => {
          if (entry.id !== id) return entry;
          const renamed = { ...entry };
          if (next === undefined) delete renamed.alias;
          else renamed.alias = next;
          return renamed;
        }),
      });
    },

    updateHostUrl: (id, rawUrl) => {
      const normalized = normalizeHostUrl(rawUrl);
      if (normalized === null) {
        throw new Error(`"${rawUrl.trim()}" is not a Tailscale address this app can reach.`);
      }
      const current = get().hosts.find((entry) => entry.id === id);
      if (current === undefined) throw new Error("That computer is not saved on this device.");
      if (current.url !== normalized.wsUrl) {
        update({ hosts: get().hosts.map((entry) => (entry.id === id ? { ...entry, url: normalized.wsUrl } : entry)) });
      }
      return normalized;
    },

    removeHost: (id, dismiss = false) => {
      const hosts = get().hosts.filter((entry) => entry.id !== id);
      const current = get().dismissedPeerIds;
      const revoked = dismiss === "revoked" && !get().renewableIds.includes(id);
      const dismissedPeerIds = (dismiss === true || revoked) && !current.includes(id) ? [...current, id] : current;
      const signedOut = get().revokedPeerIds.filter((hostId) => hostId !== id);
      const revokedPeerIds = revoked ? [...signedOut, id] : signedOut;
      const renewableIds = get().renewableIds.filter((hostId) => hostId !== id);
      const pendingJoins = get().pendingJoins.filter((entry) => entry.hostId !== id && entry.anchorId !== id);
      const vouched: Record<string, string[]> = {};
      for (const [owner, list] of Object.entries(get().vouched)) {
        if (owner !== id) vouched[owner] = list.filter((hostId) => hostId !== id);
      }
      const controlled = get().controlled.filter((hostId) => hostId !== id);
      update({ hosts, dismissedPeerIds, revokedPeerIds, renewableIds, pendingJoins, vouched, controlled });
    },

    pairedByHand: (paired) => {
      const revoked = get().revokedPeerIds;
      update({
        dismissedPeerIds: get().dismissedPeerIds.filter((id) => !revoked.includes(id)),
        revokedPeerIds: [],
        renewableIds: get().hosts.map((host) => host.id).filter((id) => id !== paired),
      });
    },

    undismissPeer: (id) => {
      const dismissedPeerIds = get().dismissedPeerIds.filter((entry) => entry !== id);
      update({ dismissedPeerIds });
    },

    addPendingJoin: (join) => {
      const rest = get().pendingJoins.filter((entry) => entry.hostId !== join.hostId);
      update({ pendingJoins: [...rest, join] });
    },

    removePendingJoin: (hostId) => {
      const pendingJoins = get().pendingJoins.filter((entry) => entry.hostId !== hostId);
      if (pendingJoins.length === get().pendingJoins.length) return;
      update({ pendingJoins });
    },

    setVouched: (ownerId, hostIds) => {
      const next = [...new Set(hostIds)];
      const before = get().vouched[ownerId];
      // Every heartbeat comes through here: only a change is worth a write.
      if (before !== undefined && before.length === next.length && before.every((id, i) => id === next[i])) return;
      update({ vouched: { ...get().vouched, [ownerId]: next } });
    },

    clearVouched: (ownerId) => {
      if (!(ownerId in get().vouched)) return;
      const vouched = { ...get().vouched };
      delete vouched[ownerId];
      update({ vouched });
    },

    markControlled: addControlled,

    uncontrol: (id) => {
      if (!get().controlled.includes(id)) return;
      update({ controlled: get().controlled.filter((hostId) => hostId !== id) });
    },

    settleAccess: (trustedId, otherId) => {
      const controlled = get().controlled.filter((id) => id !== trustedId);
      if (!controlled.includes(otherId)) controlled.push(otherId);
      const vouched = { ...get().vouched };
      delete vouched[otherId];
      update({ controlled, vouched });
    },

    settleControlled: addControlled,

    settleFull: (hostId) => {
      if (!get().controlled.includes(hostId)) return;
      update({ controlled: get().controlled.filter((id) => id !== hostId) });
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
