import type { ClientKind } from "@/protocol/ClientKind";
import type { Device } from "@/protocol/Device";
import type { PeerSummary } from "@/protocol/PeerSummary";
import { api } from "@/runtime/api";
import { displayHostAddress, linkedHostName } from "@/runtime/hosts";
import type { EnvironmentState } from "@/runtime/store";

export type HostConnectionStatus = EnvironmentState["status"];

export type TransportKind = "local" | "tailscale" | "lan" | "remote";

export interface ScannedHost {
  id: string;
  name: string;
  address: string | null;
  transport: TransportKind;
  isLocal: boolean;
  connected: boolean;
  discovered: boolean;
  status: HostConnectionStatus | "discovered";
  reachable: boolean;
  viaHostId: string | null;
  viaHostName: string | null;
  lastError: string | null;
}

export interface ScannedClient {
  /** Composite key `<hostId>:<deviceId>` so the same client paired on two hosts gets distinct edges/revoke targets. */
  key: string;
  deviceId: string;
  hostId: string;
  hostName: string;
  name: string;
  kind: ClientKind;
  online: boolean;
  current: boolean;
  pairedAt: number;
  lastSeenAt: number | null;
  scopes: string[];
  /** Whether we have a direct connection to `hostId` and can revoke this client directly. */
  canRevoke: boolean;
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

const CACHE_KEY = "m4code:device-map-cache:v1";
const CACHE_TTL_MS = 1000 * 60 * 60 * 24;

export function classifyTransport(address: string | null, isLocal = false): TransportKind {
  if (isLocal) return "local";
  if (!address) return "remote";
  const cleaned = address
    .replace(/^[a-z]+:\/\//i, "")
    .replace(/\/.*$/, "")
    .toLowerCase();
  const host = cleaned.startsWith("[")
    ? cleaned.slice(1, cleaned.indexOf("]") > 0 ? cleaned.indexOf("]") : cleaned.length)
    : cleaned.split(":")[0] ?? cleaned;
  if (host === "localhost" || host === "127.0.0.1" || host === "::1") return "local";
  if (host.endsWith(".ts.net") || /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host)) return "tailscale";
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

export function transportLabel(kind: TransportKind): string {
  switch (kind) {
    case "local":
      return "Local";
    case "tailscale":
      return "Tailscale";
    case "lan":
      return "LAN";
    case "remote":
      return "Remote";
  }
}

export function inferClientKind(device: Pick<Device, "name" | "clientKind">): ClientKind {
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

export function loadDeviceMapCache(): NetworkScanSnapshot | null {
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
    return parsed as NetworkScanSnapshot;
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

export interface HostScanInput {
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
): NetworkScanSnapshot {
  const hostMap = new Map<string, ScannedHost>();
  const hostNamesLower = new Set<string>();
  const directConnectedIds = new Set<string>();

  for (const { env } of inputs) {
    directConnectedIds.add(env.id);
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
      lastError: null,
    });
    hostNamesLower.add(env.name.trim().toLowerCase());
  }

  const peerLinkMap = new Map<string, ScannedPeerLink>();
  const peerReportedClients = new Map<string, Device[]>();

  for (const { env, peers } of inputs) {
    for (const peer of peers) {
      if (!peer.hostId) continue;
      hostNamesLower.add(peer.hostName.trim().toLowerCase());

      if (peer.clients && peer.clients.length > 0 && !directConnectedIds.has(peer.hostId)) {
        const existing = peerReportedClients.get(peer.hostId);
        if (!existing || peer.clients.length > existing.length) {
          peerReportedClients.set(peer.hostId, peer.clients);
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
          lastError: peer.lastError ?? null,
        });
      }

      if (peer.hostId !== env.id) {
        const [a, b] = env.id < peer.hostId ? [env.id, peer.hostId] : [peer.hostId, env.id];
        const linkId = `${a}--${b}`;
        const prev = peerLinkMap.get(linkId);
        peerLinkMap.set(linkId, {
          id: linkId,
          source: a,
          target: b,
          linked: Boolean(prev?.linked || peer.linked),
          reachable: Boolean(prev?.reachable || peer.reachable),
        });
      }
    }
  }

  const clients: ScannedClient[] = [];
  const seenClients = new Set<string>();

  const pushClient = (hostId: string, hostName: string, device: Device, canRevoke: boolean) => {
    const kind = inferClientKind(device);
    // Linking two desktops leaves each host holding the other's callback token and the other's window, and this
    // window holds one on the peer too (`current` there). All of them are the host-to-host link the map already draws.
    const linked = linkedHostName(device.name);
    if (kind === "desktop" && linked !== null && hostNamesLower.has(linked.toLowerCase())) return;
    const key = `${hostId}:${device.id}`;
    if (seenClients.has(key)) return;
    seenClients.add(key);
    clients.push({
      key,
      deviceId: device.id,
      hostId,
      hostName,
      name: device.name,
      kind,
      online: Boolean(device.online || device.current),
      current: Boolean(device.current),
      pairedAt: Number(device.pairedAt),
      lastSeenAt: device.lastSeenAt === null ? null : Number(device.lastSeenAt),
      scopes: device.scopes ?? [],
      canRevoke,
    });
  };

  for (const { env, devices } of inputs) {
    if (devices !== null) {
      for (const device of devices) {
        pushClient(env.id, env.name, device, true);
      }
    } else if (cachedFallback) {
      // Keep previously cached clients for an temporarily unreachable host so the map stays stable.
      for (const cached of cachedFallback.clients) {
        if (cached.hostId !== env.id) continue;
        if (seenClients.has(cached.key)) continue;
        seenClients.add(cached.key);
        clients.push({ ...cached, online: false });
      }
    }
  }

  for (const [peerHostId, reported] of peerReportedClients.entries()) {
    const host = hostMap.get(peerHostId);
    if (!host) continue;
    for (const device of reported) {
      pushClient(peerHostId, host.name, device, false);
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
    scannedAt: now,
    hosts,
    clients,
    peerLinks: [...peerLinkMap.values()],
  };
}

/**
 * Scans every connected host in the mesh in parallel (optionally triggering a live `peers.sync` first so peer-reported
 * web/mobile clients are fresh), builds the unified network graph, and persists it to localStorage cache.
 */
export async function scanNetwork(
  environments: Record<string, EnvironmentState>,
  options: { forceSync?: boolean; cachedFallback?: NetworkScanSnapshot | null } = {},
): Promise<NetworkScanSnapshot> {
  const envs = Object.values(environments);
  if (envs.length === 0) {
    const empty: NetworkScanSnapshot = { scannedAt: Date.now(), hosts: [], clients: [], peerLinks: [] };
    return empty;
  }

  const inputs: HostScanInput[] = await Promise.all(
    envs.map(async (env) => {
      if (env.status !== "open") {
        return { env, devices: null, peers: env.peers };
      }
      if (options.forceSync) {
        await api.syncPeers(env.id).catch(() => undefined);
      }
      const [devices, peers] = await Promise.all([
        api.devices(env.id).catch(() => null),
        api.peers(env.id).catch(() => env.peers),
      ]);
      return { env, devices, peers };
    }),
  );

  const snapshot = buildNetworkSnapshot(inputs, options.cachedFallback ?? loadDeviceMapCache());
  saveDeviceMapCache(snapshot);
  return snapshot;
}
