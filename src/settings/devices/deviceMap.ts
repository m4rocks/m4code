import type { ClientKind } from "@/protocol/ClientKind";
import type { Device } from "@/protocol/Device";
import type { NetworkAccess } from "@/protocol/NetworkMember";
import type { PeerSummary } from "@/protocol/PeerSummary";
import { api } from "@/runtime/api";
import { clientId, displayHostAddress } from "@/runtime/hosts";
import { isLoopbackHost, isTailscaleHost } from "@/runtime/hosts";
import { accessIn, peerListIgnoredIn } from "@/runtime/networkState";
import type { EnvironmentState } from "@/runtime/store";

export interface ScannedHost {
  id: string;
  name: string;
  address: string | null;
  /** How it is reached: `local`, `tailscale`, `lan` or `remote`. */
  transport: string;
  isLocal: boolean;
  connected: boolean;
  discovered: boolean;
  status: EnvironmentState["status"] | "discovered";
  reachable: boolean;
  viaHostId: string | null;
  viaHostName: string | null;
  access: NetworkAccess;
  /** Why it is unreachable or failing, when one is known. */
  lastError: string | null;
}

/** One host a client is paired with, as the device that host lists it under. */
export interface ClientPairing {
  hostId: string;
  hostName: string;
  deviceId: string;
  /** Whether we have a direct connection to `hostId` and can revoke this device there. */
  canRevoke: boolean;
}

export interface ScannedClient {
  /** The client's own id when it gave one (the same on every host), else `<hostId>:<deviceId>`. */
  key: string;
  /** The first host it is listed on; `pairings` holds them all. */
  hostId: string;
  hostName: string;
  pairings: ClientPairing[];
  name: string;
  kind: ClientKind;
  online: boolean;
  current: boolean;
  pairedAt: number;
  lastSeenAt: number | null;
}

export interface ScannedPeerLink {
  id: string;
  source: string;
  target: string;
  linked: boolean;
  reachable: boolean;
}

export interface NetworkScanSnapshot {
  scannedAt: number;
  hosts: ScannedHost[];
  clients: ScannedClient[];
  peerLinks: ScannedPeerLink[];
}

// v2: a client lists every host it is paired with (`pairings`).
const CACHE_KEY = "m4code:device-map-cache:v2";
const CACHE_TTL_MS = 1000 * 60 * 60 * 24;

function classifyTransport(address: string | null, isLocal: boolean): string {
  if (isLocal) return "local";
  if (!address) return "remote";
  const cleaned = address
    .replace(/^[a-z]+:\/\//i, "")
    .replace(/\/.*$/, "")
    .toLowerCase();
  const host = cleaned.startsWith("[")
    ? cleaned.slice(1, cleaned.indexOf("]") > 0 ? cleaned.indexOf("]") : cleaned.length)
    : cleaned.split(":")[0] ?? cleaned;
  if (isLoopbackHost(host)) return "local";
  if (isTailscaleHost(host)) return "tailscale";
  if (
    host.endsWith(".local") ||
    host.startsWith("10.") ||
    host.startsWith("192.168.") ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host)
  ) {
    return "lan";
  }
  return "remote";
}

function inferClientKind(device: Device): ClientKind {
  if (device.clientKind) return device.clientKind;
  const lower = device.name.toLowerCase();
  if (/iphone|ipad|android|mobile|phone/.test(lower)) return "mobile";
  if (/chrome|safari|firefox|edge|browser|web|arc|brave|opera/.test(lower)) return "browser";
  return "desktop";
}

function cleanAddress(raw: string | null | undefined, url?: string): string | null {
  if (raw) {
    return raw.replace(/^https?:\/\//, "").replace(/^wss?:\/\//, "").replace(/\/ws$/, "");
  }
  return url ? displayHostAddress(url) : null;
}

function loadDeviceMapCache(): NetworkScanSnapshot | null {
  try {
    const raw = window.localStorage.getItem(CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<NetworkScanSnapshot>;
    if (
      typeof parsed.scannedAt !== "number" ||
      !Array.isArray(parsed.hosts) ||
      !Array.isArray(parsed.clients) ||
      !Array.isArray(parsed.peerLinks)
    ) {
      return null;
    }
    if (Date.now() - parsed.scannedAt > CACHE_TTL_MS) return null;
    return {
      ...parsed,
      hosts: parsed.hosts.map((host) => ({ ...host, lastError: host.lastError ?? null })),
    } as NetworkScanSnapshot;
  } catch {
    return null;
  }
}

export function saveDeviceMapCache(snapshot: NetworkScanSnapshot): void {
  try {
    window.localStorage.setItem(CACHE_KEY, JSON.stringify(snapshot));
  } catch {
    // Storage quota or private mode; ignore silently.
  }
}

interface HostScanInput {
  env: EnvironmentState;
  devices: Device[] | null;
  peers: PeerSummary[];
}

/**
 * Pure builder that merges live per-host scans with peer-reported client lists into one unified network topology
 * (connected hosts, discovered peers, peer-to-peer mesh links, and all web/mobile/other clients).
 */
export function buildNetworkSnapshot(
  inputs: HostScanInput[],
  cachedFallback: NetworkScanSnapshot | null = null,
  now: number = Date.now(),
  selfId?: string,
): NetworkScanSnapshot {
  const hostMap = new Map<string, ScannedHost>();
  const hostNamesLower = new Set<string>();
  const directConnectedIds = new Set<string>();

  for (const { env } of inputs) {
    // Only an open socket lists a host's clients first-hand; for one that dropped, its peers' report stands in.
    if (env.status === "open") directConnectedIds.add(env.id);
    const addr = cleanAddress(env.welcome?.host.address ?? env.address, env.url);
    hostMap.set(env.id, {
      id: env.id,
      name: env.name,
      address: addr,
      transport: classifyTransport(addr, env.isLocal),
      isLocal: env.isLocal,
      connected: true,
      discovered: false,
      status: env.status,
      reachable: env.status === "open",
      viaHostId: null,
      viaHostName: null,
      access: env.access ?? env.welcome?.access ?? "full",
      lastError: env.lastError ?? null,
    });
    hostNamesLower.add(env.name.trim().toLowerCase());
  }

  const peerLinkMap = new Map<string, ScannedPeerLink>();
  const peerReportedClients = new Map<string, { clients: Device[]; reachable: boolean }>();

  for (const { env, peers } of inputs) {
    for (const peer of peers) {
      if (!peer.hostId) continue;
      hostNamesLower.add(peer.hostName.trim().toLowerCase());

      if (!directConnectedIds.has(peer.hostId) && (peer.reachable || peer.clients.length > 0)) {
        const existing = peerReportedClients.get(peer.hostId);
        if (!existing || (peer.reachable && !existing.reachable) || peer.clients.length > existing.clients.length) {
          peerReportedClients.set(peer.hostId, { clients: peer.clients, reachable: peer.reachable });
        }
      }

      if (!hostMap.has(peer.hostId)) {
        const addr = cleanAddress(peer.address);
        hostMap.set(peer.hostId, {
          id: peer.hostId,
          name: peer.hostName,
          address: addr,
          transport: classifyTransport(addr, false),
          isLocal: false,
          connected: false,
          discovered: true,
          status: "discovered",
          reachable: peer.reachable,
          viaHostId: peer.viaHostId ?? env.id,
          viaHostName: env.name,
          access: peer.access ?? "full",
          lastError: peer.lastError ?? null,
        });
      }

      if (peer.hostId !== env.id && peer.access === "controlled") {
        const host = hostMap.get(peer.hostId);
        if (host !== undefined) host.access = "controlled";
      }

      // A host that is down says nothing itself; a linked peer's report may say why it is unreachable.
      const known = hostMap.get(peer.hostId);
      if (known !== undefined && known.lastError === null && peer.lastError) known.lastError = peer.lastError;

      if (peer.hostId !== env.id) {
        const [a, b] = env.id < peer.hostId ? [env.id, peer.hostId] : [peer.hostId, env.id];
        const linkId = `${a}--${b}`;
        const prev = peerLinkMap.get(linkId);
        peerLinkMap.set(linkId, {
          id: linkId,
          source: a,
          target: b,
          linked: prev?.linked || peer.linked,
          reachable: prev?.reachable || peer.reachable,
        });
      }
    }
  }

  const clients: ScannedClient[] = [];
  const byKey = new Map<string, ScannedClient>();

  const pushClient = (hostId: string, hostName: string, device: Device, canRevoke: boolean): string | null => {
    // Linking two desktops leaves each host holding the other's callback token (`peerLink`) and the other's window,
    // which are the host-to-host link the map already draws. Only the window is told by its name, so an ordinary
    // client cannot hide itself by naming itself `Peer · <host>`.
    if (device.peerLink) return null;
    const linked = /^m4code Desktop \((.+)\)$/.exec(device.name.trim())?.[1]?.trim();
    if (linked !== undefined && hostNamesLower.has(linked.toLowerCase())) return null;
    // A client that pairs with several hosts gives each the same id, so it is one client with several pairings.
    const key = device.clientId ?? `${hostId}:${device.id}`;
    const { lastSeenAt, pairedAt } = device;
    const online = device.online || device.current;
    const pairing: ClientPairing = { hostId, hostName, deviceId: device.id, canRevoke };
    const known = byKey.get(key);
    if (known !== undefined) {
      if (known.pairings.some((p) => p.hostId === hostId)) return key;
      known.pairings.push(pairing);
      known.online ||= online;
      known.current ||= device.current;
      known.pairedAt = Math.min(known.pairedAt, pairedAt);
      if (lastSeenAt !== null && (known.lastSeenAt === null || lastSeenAt > known.lastSeenAt)) known.lastSeenAt = lastSeenAt;
      return key;
    }
    const client: ScannedClient = {
      key,
      hostId,
      hostName,
      pairings: [pairing],
      name: device.name,
      kind: inferClientKind(device),
      online,
      current: device.current || key === selfId,
      pairedAt,
      lastSeenAt,
    };
    byKey.set(key, client);
    clients.push(client);
    return key;
  };

  // Merge in strict freshness order: live host listings first, then peer-reported lists, then cached fallback only for
  // offline hosts with no fresher report (carrying only that host's pairing, with `canRevoke: false`).
  const liveHosts = new Set<string>();
  const liveKeys = new Map<string, Set<string>>();
  for (const { env, devices } of inputs) {
    if (devices !== null) {
      liveHosts.add(env.id);
      const keys = new Set<string>();
      for (const device of devices) {
        const key = pushClient(env.id, env.name, device, env.status === "open");
        if (key !== null) keys.add(key);
      }
      liveKeys.set(env.id, keys);
    }
  }

  const reportedHosts = new Set<string>();
  const reportedKeys = new Map<string, Set<string>>();
  for (const [peerHostId, { clients: reported }] of peerReportedClients.entries()) {
    if (liveHosts.has(peerHostId)) continue;
    const host = hostMap.get(peerHostId);
    if (!host) continue;
    reportedHosts.add(peerHostId);
    const keys = new Set<string>();
    for (const device of reported) {
      const key = pushClient(peerHostId, host.name, device, false);
      if (key !== null) keys.add(key);
    }
    reportedKeys.set(peerHostId, keys);
  }

  // Removal is network-wide: a host that no longer lists a cached client means it was revoked everywhere, even while
  // another computer that still cached it is offline.
  const revokedEverywhere = new Set<string>();
  for (const cached of cachedFallback?.clients ?? []) {
    for (const pairing of cached.pairings ?? []) {
      const live = liveKeys.get(pairing.hostId);
      if (live !== undefined && !live.has(cached.key)) {
        revokedEverywhere.add(cached.key);
        break;
      }
      const reported = reportedKeys.get(pairing.hostId);
      if (reported !== undefined && !reported.has(cached.key)) {
        revokedEverywhere.add(cached.key);
        break;
      }
    }
  }

  if (cachedFallback) {
    for (const { env, devices } of inputs) {
      if (devices !== null || reportedHosts.has(env.id)) continue;
      for (const cached of cachedFallback.clients) {
        if (revokedEverywhere.has(cached.key)) continue;
        const hostPairing = cached.pairings?.find((p) => p.hostId === env.id);
        if (!hostPairing) continue;
        const offlinePairing: ClientPairing = { ...hostPairing, hostName: env.name, canRevoke: false };
        const known = byKey.get(cached.key);
        if (known !== undefined) {
          if (!known.pairings.some((p) => p.hostId === env.id)) {
            known.pairings.push(offlinePairing);
          }
          continue;
        }
        const client: ScannedClient = {
          ...cached,
          hostId: env.id,
          hostName: env.name,
          pairings: [offlinePairing],
          online: false,
          current: cached.current || cached.key === selfId,
        };
        byKey.set(cached.key, client);
        clients.push(client);
      }
    }
  }

  const hosts = [...hostMap.values()].sort(
    (a, b) =>
      Number(b.isLocal) - Number(a.isLocal) ||
      Number(b.connected) - Number(a.connected) ||
      a.name.localeCompare(b.name),
  );
  clients.sort(
    (a, b) =>
      Number(b.online) - Number(a.online) ||
      a.hostName.localeCompare(b.hostName) ||
      a.name.localeCompare(b.name),
  );

  return {
    scannedAt: liveHosts.size > 0 || reportedHosts.size > 0 ? now : (cachedFallback?.scannedAt ?? now),
    hosts,
    clients,
    peerLinks: [...peerLinkMap.values()],
  };
}

/**
 * Scans every connected host in the mesh in parallel (after a live `peers.sync`, so peer-reported web/mobile clients
 * are fresh), builds the unified network graph, and persists it to localStorage cache.
 */
export async function scanNetwork(environments: Record<string, EnvironmentState>): Promise<NetworkScanSnapshot> {
  const envs = Object.values(environments);
  if (envs.length === 0) return { scannedAt: Date.now(), hosts: [], clients: [], peerLinks: [] };

  const inputs: HostScanInput[] = await Promise.all(
    envs.map(async (host) => {
      const env = { ...host, access: accessIn(environments, host.id) };
      // One that is controlled, or in a dispute, is asked about nobody but itself.
      const ignored = peerListIgnoredIn(environments, host.id);
      if (env.status !== "open") {
        return { env, devices: null, peers: env.peers };
      }
      await api.syncPeers(env.id).catch(() => undefined);
      const [devices, peers] = await Promise.all([
        api.devices(env.id).catch(() => null),
        ignored ? [] : api.peers(env.id).catch(() => env.peers),
      ]);
      return { env, devices, peers };
    }),
  );

  const snapshot = buildNetworkSnapshot(inputs, loadDeviceMapCache(), Date.now(), clientId());
  saveDeviceMapCache(snapshot);
  return snapshot;
}
