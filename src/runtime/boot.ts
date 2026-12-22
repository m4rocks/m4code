import { toast } from "sonner";

import { messageOf } from "@/lib/errors";
import { deviceNameFromUserAgent, isUnpaired, pair } from "@/pairing/pairing";
import { getPlatform, type Platform } from "@/platform";
import type { Event } from "@/protocol/Event";
import type { NotifyKind } from "@/protocol/NotifyKind";
import type { PeerSummary } from "@/protocol/PeerSummary";
import { useNewSessionTarget } from "@/sessions/newSession";

import { api, registerConnection, rekeyConnection, unregisterConnection } from "./api";
import { loadThread, routeEvent } from "./details";
import { createEventBatcher } from "./eventBatch";
import {
  clientId,
  desktopLinkName,
  displayHostAddress,
  isLoopbackHost,
  normalizeHostUrl,
  pageCanReach,
  reachableSocketUrl,
  savedHostToken,
  useHosts,
  type SavedHost,
} from "./hosts";
import { clearRemoteCheckpoints, startRelay } from "./relay";
import { deleteReplicas } from "./replicaDb";
import { Connection, PROTOCOL_VERSION, ProtocolMismatchError } from "./rpc";
import { tryRestoreSelection, useSelection } from "./selection";
import { forgetHost, rememberedHosts, rememberHost, replicas, syncCloses } from "./sessionCache";
import { installAppBadge } from "./appBadge";
import { pushEnabled, registerPush } from "./push";
import { useAppStore } from "./store";

/**
 * Multi-host runtime pool. Every paired desktop host (plus the local in-process host on desktop) maintains its own
 * live WebSocket simultaneously. Sessions, projects, settings, and peer-discovery events merge into `useAppStore`
 * while every RPC routes to the session's owning host.
 */

export interface Runtime {
  connection: Connection;
  platform: Platform;
  reconnectAll(): void;
  stop(): void;
}

type HostEventListener = (method: string, params: unknown, hostId: string) => void;

type Sequenced = Extract<Event, { seq: number }>;

interface MountedHost {
  slotId: string;
  realId: string;
  isLocal: boolean;
  name: string;
  url: string;
  token: string | null;
  connection: Connection;
  resyncing: Promise<void> | null;
  /** A resync asked for while one was running, which may have read the host before what it was asked for. */
  resyncAgain: boolean;
  probingAuth: boolean;
  /** The number of the welcome held from this socket: an event up to it is older than what that welcome said. */
  welcomed: number;
  /** Numbered events that arrived while a welcome was on its way, which may be newer than it. */
  early: Sequenced[] | null;
  detach: () => void;
}

const mounted = new Map<string, MountedHost>();
const eventListeners = new Set<HostEventListener>();
const connectingPeers = new Set<string>();
const PEER_RETRY_BASE_MS = 15_000;
const PEER_RETRY_MAX_MS = 15 * 60_000;
const peerBackoff = new Map<string, { attempts: number; nextAt: number }>();

let running: Runtime | null = null;

/** Every host's events, applied once a frame (`eventBatch.ts`). */
const hostEvents = createEventBatcher((hostId, event) => {
  if (runtimePlatform !== null) receiveForHost(runtimePlatform, hostId, event);
});

function helloFailed(connection: Connection, error: unknown, context: string, entry?: MountedHost): void {
  if (error instanceof ProtocolMismatchError) {
    connection.close();
    const store = useAppStore.getState();
    if (entry) {
      hostEvents.drop(entry.realId);
      if (entry.slotId !== entry.realId) hostEvents.drop(entry.slotId);
      store.removeEnvironment(entry.realId);
      store.upsertEnvironment({
        id: entry.realId,
        name: entry.name,
        url: entry.url,
        isLocal: entry.isLocal,
        status: "offline",
      });
    } else {
      store.removeEnvironment(store.primaryHostId ?? "local");
      store.setStatus("offline");
    }
    toast.error("Update m4code", {
      description: `This client uses protocol ${PROTOCOL_VERSION}, but the host uses ${error.hostVersion}.`,
    });
  }
  console.error(`${context} failed`, error);
}

let starting: Promise<Runtime> | null = null;
let runtimePlatform: Platform | null = null;

export function currentRuntime(): Runtime | null {
  return running;
}

/** Subscribes to raw host notifications across EVERY connected host (terminals, file watchers, etc.). */
export function subscribeHostEvents(listener: HostEventListener): () => void {
  eventListeners.add(listener);
  return () => {
    eventListeners.delete(listener);
  };
}

/**
 * Events from every connected host, the pooled hosts and this window's own connection, with the id of the host that
 * sent each (the primary host's for the window's own connection).
 */
export function subscribeEveryHostEvent(listener: (method: string, params: unknown, hostId: string | null) => void): () => void {
  const unsubscribePool = subscribeHostEvents(listener);
  const unsubscribeRuntime = currentRuntime()?.connection.onEvent((method, params) =>
    listener(method, params, useAppStore.getState().primaryHostId));
  return () => {
    unsubscribePool();
    unsubscribeRuntime?.();
  };
}

/**
 * How this client is listed on a host it pairs with on its own (a peer discovered through another host). A browser
 * takes the name a manual pairing gives it ("Safari on iPhone"), so the same phone is recognisable on every host.
 */
function deviceName(platform: Platform): string {
  if (platform.kind !== "desktop") return deviceNameFromUserAgent(navigator.userAgent);
  return `${platform.platformName.charAt(0).toUpperCase()}${platform.platformName.slice(1)} desktop`;
}

function findMounted(hostId: string): MountedHost | undefined {
  const direct = mounted.get(hostId);
  if (direct) return direct;
  for (const entry of mounted.values()) {
    if (entry.realId === hostId || entry.slotId === hostId) return entry;
  }
  return undefined;
}

/** The window's own host until its `host.hello` answer says its real id. */
const LOCAL_SLOT = "local";

function localEnvironmentId(): string | null {
  for (const entry of mounted.values()) {
    if (entry.isLocal) return entry.realId;
  }
  return null;
}

async function reloadHost(entry: MountedHost, platform: Platform): Promise<void> {
  const early: Sequenced[] = [];
  entry.early = early;
  const welcome = await api
    .hello(
      {
        clientKind: platform.kind,
        clientId: clientId(),
        deviceName: deviceName(platform),
      },
      entry.realId,
    )
    .finally(() => {
      entry.early = null;
    });
  // What the host sent before this answer lands first, under the id it came in on, as it did before events waited
  // for a frame; the welcome then replaces it and moves the host to its real id.
  hostEvents.flush();
  // Disconnected while the answer was on its way: mounting it again would bring back a host the user just removed.
  if (findMounted(entry.realId) !== entry) return;
  const newId = welcome.host.environmentId || entry.realId;
  // A desktop that once paired with its own host as a remote one, or a host saved twice under two addresses: the same
  // host mounted twice is listed twice. The window's own host stays; otherwise this answer replaces the older one.
  const twin = findMounted(newId);
  if (twin !== undefined && twin !== entry) {
    const drop = twin.isLocal ? entry : twin;
    unmountHost(drop);
    useHosts.getState().removeHost(drop.slotId);
    if (drop === entry) return;
  }
  if (newId !== entry.realId) {
    const oldId = entry.realId;
    mounted.delete(oldId);
    entry.realId = newId;
    mounted.set(newId, entry);
    rekeyConnection(oldId, newId);
  }
  entry.name = welcome.host.hostName || entry.name;
  // Sync whether the app is in use immediately on (re)connect so a backgrounded mobile tab still receives web push.
  if (typeof document !== "undefined") {
    void api.setVisibility(inUse(), entry.realId).catch(() => {});
  }

  // Keep saved remote host metadata (display name / id) fresh in localStorage.
  if (!entry.isLocal && entry.token) {
    const saved = useHosts.getState().hosts.find((h) => h.url === entry.url || h.id === entry.realId);
    if (saved && (saved.id !== entry.realId || saved.name !== entry.name)) {
      useHosts.getState().addHost({
        id: entry.realId,
        name: entry.name,
        url: entry.url,
        token: entry.token,
      });
    }
  }

  useAppStore.getState().applyEnvironmentWelcome(entry.slotId, welcome, {
    url: entry.url,
    isLocal: entry.isLocal,
    address: welcome.host.address ?? displayHostAddress(entry.url),
  });
  // The host answers from before it sent these, so the welcome just put older rows over them.
  entry.welcomed = welcome.seq;
  for (const event of early) if (event.seq > welcome.seq) routeEvent(event, entry.realId);
  // The welcome may have renamed the environment id; keep the new-session target on the same host.
  if (entry.slotId !== entry.realId) useNewSessionTarget.getState().remapHost(entry.slotId, entry.realId);
  entry.slotId = entry.realId;
  void syncCloses(entry.realId, welcome.threads, api.triageThread);
  tryRestoreSelection();

  // Re-fetch any open conversations owned by this host (subscriptions are per-socket).
  const store = useAppStore.getState();
  const ownedOpen = store.openThreads.filter((id) => store.threadHosts[id] === entry.realId);
  await Promise.all(ownedOpen.map((id) => loadThread(id, { refresh: true })));

  // Auto-discover and connect any reachable peers advertised by this host.
  if (welcome.peers && welcome.peers.length > 0) {
    void autoConnectPeers(entry.realId, welcome.peers);
  }
  // Until the window's own host answered, its id was unknown and every peer list was set aside (`autoConnectPeers`).
  if (entry.isLocal) {
    for (const env of Object.values(useAppStore.getState().environments)) {
      if (env.id !== entry.realId) void autoConnectPeers(env.id, env.peers);
    }
  }
}

function resyncHost(entry: MountedHost, platform: Platform): Promise<void> {
  if (entry.resyncing !== null) {
    entry.resyncAgain = true;
    return entry.resyncing;
  }
  entry.resyncing = (async () => {
    // One more pass for a resync asked for mid-way: the pass running may already hold a snapshot from before it.
    do {
      entry.resyncAgain = false;
      await reloadHost(entry, platform);
    } while (entry.resyncAgain && findMounted(entry.realId) === entry);
  })().finally(() => {
    entry.resyncing = null;
    entry.resyncAgain = false;
  });
  return entry.resyncing;
}

/**
 * Automatically pairs and connects to reachable peers discovered through an already-connected host (e.g. when Web
 * pairs with Desktop A and A is linked to B and C, or when Desktop A links with Desktop B and B links back).
 */
async function autoConnectPeers(viaHostId: string, peers: readonly PeerSummary[]): Promise<void> {
  const localId = localEnvironmentId();
  // The window's own host has not said its id yet, so a peer list naming it could not be told apart from another host:
  // pairing with it would save this desktop as a remote host of its own.
  if (localId === LOCAL_SLOT) return;
  const dismissed = new Set(useHosts.getState().dismissedPeerIds);
  const viaEntry = findMounted(viaHostId);
  const viaIsLoopback = viaEntry !== undefined && isLoopbackHost(new URL(viaEntry.url).hostname);
  const now = Date.now();

  for (const peer of peers) {
    if (!peer.hostId || !peer.reachable) continue;
    if (peer.hostId === localId) continue;
    if (dismissed.has(peer.hostId)) continue;
    if (connectingPeers.has(peer.hostId)) continue;
    const retry = peerBackoff.get(peer.hostId);
    if (retry !== undefined && retry.nextAt > now) continue;
    // An HTTPS page cannot open a plain address (mixed content): trying would only spend an invite every sync. Its
    // sessions still come through the peer list.
    const address = reachableSocketUrl(peer.address);
    if (address === null) continue;
    const addrIsLoopback = isLoopbackHost(new URL(address).hostname);
    // A remote host without Tailscale may advertise its own loopback; never pair against our own loopback for it.
    if (addrIsLoopback && !viaIsLoopback) continue;
    const entry = findMounted(peer.hostId);
    const saved = useHosts.getState().hosts.find((h) => h.id === peer.hostId);
    // A desktop that moved (another port, or Tailscale HTTPS turned on) is where its peer says it is now, and the token
    // this client holds there still holds; the old address would be retried forever. Only once its socket gave up, only
    // on the word of a desktop linked to it (one further away may not have heard of the move), and never onto loopback,
    // which on this device is not that desktop.
    if (
      saved !== undefined &&
      saved.url !== address &&
      peer.linked &&
      !addrIsLoopback &&
      (entry === undefined || entry.connection.getStatus() === "offline")
    ) {
      if (entry !== undefined) unmountHost(entry);
      const moved = { ...saved, url: address };
      useHosts.getState().addHost(moved);
      connectSavedHost(moved);
      continue;
    }
    if (entry !== undefined) continue;
    if (saved !== undefined) {
      connectSavedHost(saved);
      continue;
    }
    void connectDiscoveredPeer(peer.hostId, viaHostId, true);
  }
}

/**
 * Connects directly to a peer discovered through `viaHostId` by asking `viaHostId` for a one-time pairing invite
 * (`peers.invite`) and redeeming it directly against the peer over Tailscale/LAN.
 */
export async function connectDiscoveredPeer(
  peerHostId: string,
  viaHostId: string,
  silent = false,
): Promise<boolean> {
  if (findMounted(peerHostId)) return true;
  if (connectingPeers.has(peerHostId)) {
    if (!silent) toast.message("Already connecting to that desktop…");
    return false;
  }
  if (!silent) peerBackoff.delete(peerHostId);
  // A quiet attempt still says why it failed somewhere: a device that stays gray for no stated reason is unfixable.
  const fail = (title: string, description?: string): false => {
    if (silent) {
      const attempts = (peerBackoff.get(peerHostId)?.attempts ?? 0) + 1;
      const delay = Math.min(PEER_RETRY_MAX_MS, PEER_RETRY_BASE_MS * 2 ** (attempts - 1));
      peerBackoff.set(peerHostId, { attempts, nextAt: Date.now() + delay });
      console.warn(title, description ?? "");
    } else {
      toast.error(title, { description });
    }
    return false;
  };
  connectingPeers.add(peerHostId);
  try {
    const platform = runtimePlatform ?? (await getPlatform());
    const invite = await api.invitePeer(peerHostId, viaHostId);
    const normalized = normalizeHostUrl(invite.address);
    if (!normalized) return fail(`Invalid address for ${invite.hostName}`, invite.address);
    if (!pageCanReach(normalized.wsUrl)) {
      return fail(`Cannot reach ${invite.hostName} from this page`, "Check Remote access in Settings > Devices on that desktop. Browser connections require HTTPS.");
    }
    const label =
      platform.kind === "desktop"
        ? desktopLinkName(useAppStore.getState().environments[localEnvironmentId() ?? ""]?.name ?? platform.platformName)
        : deviceName(platform);
    const outcome = await pair(normalized.wsUrl, invite.code, label, savedHostToken(normalized.wsUrl, invite.hostId));
    if (!outcome.ok) return fail(`Could not connect to ${invite.hostName}`, outcome.message);
    const saved: SavedHost = {
      id: outcome.environmentId ?? invite.hostId,
      name: outcome.hostName ?? invite.hostName,
      url: normalized.wsUrl,
      token: outcome.token,
    };
    peerBackoff.delete(peerHostId);
    useHosts.getState().addHost(saved);
    connectSavedHost(saved);
    return true;
  } catch (error) {
    return fail("Could not connect to that desktop", messageOf(error));
  } finally {
    connectingPeers.delete(peerHostId);
  }
}

function mountHost(
  platform: Platform,
  opts: { id: string; name: string; url: string; token: string | null; isLocal: boolean },
): MountedHost {
  const existing = findMounted(opts.id);
  if (existing) return existing;

  const connection = new Connection({ url: opts.url, token: opts.token });
  const entry: MountedHost = {
    slotId: opts.id,
    realId: opts.id,
    isLocal: opts.isLocal,
    name: opts.name,
    url: opts.url,
    token: opts.token,
    connection,
    resyncing: null,
    resyncAgain: false,
    probingAuth: false,
    welcomed: 0,
    early: null,
    detach: () => {},
  };

  mounted.set(opts.id, entry);
  registerConnection(opts.id, connection, { url: opts.url, token: opts.token, primary: opts.isLocal });
  useAppStore.getState().upsertEnvironment({
    id: opts.id,
    name: opts.name,
    url: opts.url,
    address: opts.url ? displayHostAddress(opts.url) : null,
    isLocal: opts.isLocal,
    status: connection.getStatus(),
  });

  const detachStatus = connection.onStatus((status) => {
    useAppStore.getState().setEnvironmentStatus(entry.realId, status);
    if (status === "open") {
      entry.probingAuth = false;
      // A host that restarted counts from the start again.
      entry.welcomed = 0;
      resyncHost(entry, platform)
        // After the hello, which settles the host's real id: each paired host learns where this browser hears notices.
        .then(() => (entry.isLocal ? undefined : registerPush(entry.realId)))
        .catch((error: unknown) => {
          helloFailed(entry.connection, error, "host.hello", entry);
        });
      return;
    }
    // Check if a remote host revoked our pairing token so we don't spin forever on a 401.
    if (!entry.isLocal && (status === "reconnecting" || status === "offline") && !entry.probingAuth) {
      entry.probingAuth = true;
      void isUnpaired(entry.url, entry.token)
        .then((refused) => {
          if (!refused || findMounted(entry.realId) !== entry) return;
          toast.error(`Disconnected from ${entry.name}`, {
            description: "Pairing was revoked on that machine.",
          });
          // Dismissed as well: re-pairing through a linked peer on the next peers event would undo the revoke.
          void disconnectHost(entry.realId);
        })
        .finally(() => {
          entry.probingAuth = false;
        });
    }
  });

  const detachEvents = connection.onEvent((method, params) => {
    for (const listener of eventListeners) {
      listener(method, params, entry.realId);
    }
    if (method === "resync") {
      // What came before the resync lands first, so the fresh snapshot is what stays.
      hostEvents.flush();
      resyncHost(entry, platform).catch((error: unknown) => {
        helloFailed(entry.connection, error, "resync", entry);
      });
      return;
    }
    if (method !== "event") return;
    const event = params as Event;
    if ("seq" in event) {
      if (event.seq <= entry.welcomed) return;
      entry.early?.push(event);
    }
    hostEvents.push(entry.realId, event);
    if (event.type === "peers") {
      void autoConnectPeers(entry.realId, event.peers);
    }
  });

  entry.detach = () => {
    detachStatus();
    detachEvents();
  };

  connection.connect();
  return entry;
}

/** Connects to a newly paired or saved remote desktop host alongside every already-connected host. */
export function connectSavedHost(host: SavedHost): void {
  const platform = runtimePlatform;
  if (platform === null) return;
  if (host.id === localEnvironmentId()) return;
  const existing = findMounted(host.id);
  if (existing) {
    if (existing.url === host.url && existing.token === host.token) return;
    unmountHost(existing);
  }
  mountHost(platform, {
    id: host.id,
    name: host.name,
    url: host.url,
    token: host.token,
    isLocal: false,
  });
}

function unmountHost(entry: MountedHost): void {
  hostEvents.flush();
  entry.detach();
  entry.connection.close();
  mounted.delete(entry.realId);
  mounted.delete(entry.slotId);
  unregisterConnection(entry.realId);
  unregisterConnection(entry.slotId);

  const selected = useSelection.getState().threadId;
  if (selected !== null && useAppStore.getState().threadHosts[selected] === entry.realId) {
    useSelection.getState().select(null);
  }
  useAppStore.getState().removeEnvironment(entry.realId);
}

/** Triggers an immediate reconnect on a mounted host whose socket is offline or backing off. */
export function reconnectHost(hostId: string): boolean {
  const entry = findMounted(hostId);
  if (!entry) return false;
  entry.connection.connect();
  return true;
}

/**
 * Disconnects and removes a remote host without affecting the local host or other connected devices, and dismisses it
 * so a linked peer does not pair it again. While the socket is still open this client first revokes its own device
 * there, so the host does not keep listing a client that no longer holds the token.
 */
export async function disconnectHost(hostId: string): Promise<void> {
  const entry = findMounted(hostId);
  if (entry && !entry.isLocal && entry.connection.getStatus() === "open") {
    const self = await api.devices(entry.realId).then((devices) => devices.find((device) => device.current), () => undefined);
    if (self) await api.revokeDevice(self.id, entry.realId).catch(() => undefined);
  }
  // Forgotten and dismissed before it goes, so the list it leaves behind is drawn without its sessions, which a linked
  // desktop or this client's memory would otherwise list again.
  const id = entry?.realId ?? hostId;
  useHosts.getState().removeHost(id, true);
  forgetHost(id);
  clearRemoteCheckpoints(id);
  await deleteReplicas(id).catch(() => undefined);
  if (entry && !entry.isLocal) unmountHost(entry);
}

/**
 * Keeps each remote desktop's sessions as this client last saw them (`sessionCache`), so they stay listed while it is
 * away. Written a moment after the lists settle, not on every event.
 */
function rememberSessions(): () => void {
  let timer: number | undefined;
  const save = () => {
    timer = undefined;
    const environments = Object.values(useAppStore.getState().environments);
    for (const env of environments) {
      if (!env.isLocal && env.welcome !== null) rememberHost(env.id, env.name, Object.values(env.threads));
    }
    // A desktop nothing names any more (removed, or back under a new id) would stay listed as offline for good.
    // Wait until every mounted host has reported its peers before pruning, so an offline or slow startup cannot
    // discard cached peer sessions or pending close decisions.
    if (environments.length === 0 || environments.some((env) => env.welcome === null)) return;
    const known = new Set([
      ...useHosts.getState().hosts.map((host) => host.id),
      ...environments.flatMap((env) => [env.id, ...env.peers.map((peer) => peer.hostId)]),
    ]);
    const cachedHosts = new Set([...Object.keys(rememberedHosts()), ...Array.from(replicas.values(), (row) => row.hostId)]);
    for (const id of cachedHosts) if (!known.has(id)) {
      forgetHost(id);
      clearRemoteCheckpoints(id);
      void deleteReplicas(id).catch(() => undefined);
    }
  };
  const unsubscribe = useAppStore.subscribe((state, previous) => {
    if (state.environments !== previous.environments) timer ??= window.setTimeout(save, 2000);
  });
  return () => {
    unsubscribe();
    window.clearTimeout(timer);
  };
}

/**
 * Whether the user is looking at the app, which is what the host's `host.visibility` means: it holds web push back
 * while any client is in use. A desktop window stays `visible` behind other apps, so it counts only while focused;
 * otherwise an open desktop window would keep every notice off the phone.
 */
export function inUse(): boolean {
  return document.visibilityState === "visible" && document.hasFocus();
}

/** How long the app may be out of sight before coming back reloads every host, rather than trusting its socket. */
export const RESUME_RELOAD_AFTER_MS = 30_000;

/**
 * Tracks how long the app was out of sight. `visible` takes each visibility change and says whether this one brings
 * the app back after at least `RESUME_RELOAD_AFTER_MS` away. A suspended phone may have slept through the end of a
 * turn, and a socket that survived the sleep can still hold an out-of-date picture.
 */
export function createAwayClock(now: () => number): { visible: (visible: boolean) => boolean } {
  let hiddenAt: number | null = null;
  return {
    visible: (visible) => {
      if (!visible) {
        hiddenAt ??= now();
        return false;
      }
      const back = hiddenAt !== null && now() - hiddenAt >= RESUME_RELOAD_AFTER_MS;
      hiddenAt = null;
      return back;
    },
  };
}

/** Starts the multi-host runtime once; later calls (React StrictMode mounts twice) return the same instance. */
export async function startRuntime(): Promise<Runtime> {
  if (running) return running;
  starting ??= start();
  return starting;
}

async function start(): Promise<Runtime> {
  const platform = await getPlatform();
  runtimePlatform = platform;

  let primaryConnection: Connection | null = null;
  if (platform.kind === "desktop") {
    const local = await platform.connection();
    const localEntry = mountHost(platform, {
      id: LOCAL_SLOT,
      name: "This computer",
      url: local.url,
      token: local.token,
      isLocal: true,
    });
    primaryConnection = localEntry.connection;
  }

  for (const saved of useHosts.getState().hosts) {
    const entry = mountHost(platform, {
      id: saved.id,
      name: saved.name,
      url: saved.url,
      token: saved.token,
      isLocal: false,
    });
    primaryConnection ??= entry.connection;
  }

  if (mounted.size === 0) {
    useAppStore.getState().setStatus("offline");
  }

  // A phone freezes a backgrounded page's sockets; on its way back every host's socket proves it is alive or is
  // replaced, instead of the conversation sitting stale until the silence check notices. Also tell every host
  // whether the app is in use so it skips web push while the user is already looking at it.
  const away = createAwayClock(() => Date.now());
  away.visible(document.visibilityState === "visible");
  const reportAttention = () => {
    const using = inUse();
    for (const hostId of mounted.keys()) void api.setVisibility(using, hostId).catch(() => {});
  };
  const reportVisibility = () => {
    const visible = document.visibilityState === "visible";
    const wasAway = away.visible(visible);
    reportAttention();
    if (!visible) return;
    for (const entry of mounted.values()) {
      entry.connection.check();
      // Back after a while on a socket that still looks open: reload what it shows anyway, as a fresh launch would.
      // A socket that is not open reloads on its own once it opens again.
      if (wasAway && entry.connection.getStatus() === "open") {
        resyncHost(entry, platform).catch((error: unknown) => {
          helloFailed(entry.connection, error, "resync on resume", entry);
        });
      }
    }
  };
  const restored = (event: PageTransitionEvent) => {
    if (event.persisted) reportVisibility();
  };
  document.addEventListener("visibilitychange", reportVisibility);
  window.addEventListener("pageshow", restored);
  window.addEventListener("online", reportVisibility);
  window.addEventListener("focus", reportAttention);
  window.addEventListener("blur", reportAttention);
  const detachBadge = platform.kind === "desktop" ? () => {} : installAppBadge();
  const detachMemory = rememberSessions();
  const detachRelay = startRelay();

  const fallbackConnection = primaryConnection ?? new Connection({ url: "", token: null });
  const runtime: Runtime = {
    connection: fallbackConnection,
    platform,
    reconnectAll: () => {
      for (const entry of mounted.values()) {
        entry.connection.connect();
      }
    },
    stop: () => {
      document.removeEventListener("visibilitychange", reportVisibility);
      window.removeEventListener("pageshow", restored);
      window.removeEventListener("online", reportVisibility);
      window.removeEventListener("focus", reportAttention);
      window.removeEventListener("blur", reportAttention);
      detachBadge();
      detachRelay();
      detachMemory();
      for (const entry of [...mounted.values()]) {
        unmountHost(entry);
      }
      peerBackoff.clear();
      if (running === runtime) running = null;
      starting = null;
    },
  };
  running = runtime;
  return runtime;
}

/**
 * Single-connection attach helper kept for unit tests (`boot.test.ts`).
 */
export function attachRuntime(platform: Platform, connection: Connection): () => void {
  let resyncing: Promise<void> | null = null;
  const doResync = () => {
    resyncing ??= (async () => {
      const welcome = await api.hello({
        clientKind: platform.kind,
        clientId: clientId(),
        deviceName: deviceName(platform),
      });
      useAppStore.getState().applyWelcome(welcome);
      tryRestoreSelection();
      const open = [...useAppStore.getState().openThreads];
      await Promise.all(open.map((id) => loadThread(id, { refresh: true })));
    })().finally(() => {
      resyncing = null;
    });
    return resyncing;
  };

  const detachStatus = connection.onStatus((status) => {
    useAppStore.getState().setStatus(status);
    if (status !== "open") return;
    doResync().catch((error: unknown) => {
      helloFailed(connection, error, "host.hello");
    });
  });

  const detachEvents = connection.onEvent((method, params) => {
    if (method === "resync") {
      doResync().catch((error: unknown) => {
        helloFailed(connection, error, "resync");
      });
      return;
    }
    if (method !== "event") return;
    receiveForHost(platform, undefined, params as Event);
  });

  return () => {
    detachStatus();
    detachEvents();
  };
}

function receiveForHost(platform: Platform, hostId: string | undefined, event: Event): void {
  routeEvent(event, hostId);
  if (event.type === "notify") notify(platform, event.title, event.body, event.kind, event.threadId);
  // Nothing is selected rather than a thread that no longer exists.
  if (event.type === "threadRemoved" && useSelection.getState().threadId === event.id) {
    useSelection.getState().select(null);
  }
}

function notify(platform: Platform, title: string, body: string, kind: NotifyKind, threadId: string | null): void {
  // The Tauri shell shows `notify` events itself while its window is unfocused; showing them here too doubles them.
  if (platform.kind === "desktop") return;
  if (kind === "info") return;
  // Don't pop notifications on mobile/web while the app is open in the foreground.
  if (typeof document !== "undefined" && document.visibilityState === "visible") return;
  // With push on, every host pushes this notice too, and the worker shows that one.
  if (pushEnabled()) return;
  platform.notify(title, body, threadId).catch(() => {
    // A refused notification must never take the app down.
  });
}
