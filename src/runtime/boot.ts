import type { JSONContent } from "@tiptap/react";

import { localDrafts, readDraft, writeDraft } from "@/composer/composer.logic";
import { NEW_SESSION_DRAFT, useComposerDraft } from "@/composer/composerDraft";
import { addToDraft } from "@/composer/editor/draft.logic";
import { messageOf } from "@/lib/errors";
import { answersAs, isUnpaired, pair } from "@/pairing/pairing";
import { getPlatform, type Platform } from "@/platform";
import type { Event } from "@/protocol/Event";
import type { NotifyKind } from "@/protocol/NotifyKind";
import type { PeerSummary } from "@/protocol/PeerSummary";
import type { ThreadSummary } from "@/protocol/ThreadSummary";
import { followClosed } from "@/sessions/followClosed";
import { useNewSessionTarget } from "@/sessions/newSession";
import { useTerminals } from "@/terminal/tabs.logic";

import {
  api,
  forgetLiveRelay,
  registerConnection,
  rekeyConnection,
  unsubscribeLiveTarget,
  unregisterConnection,
} from "./api";
import { installAppBadge } from "./appBadge";
import { detailThreadId, loadThread, routeEvent, routeEvents } from "./details";
import { createEventBatcher } from "./eventBatch";
import { lazyToast } from "./lazyToast";
import {
  clientId,
  desktopLinkName,
  deviceNameFromUserAgent,
  displayHostAddress,
  displayHostName,
  isLoopbackHost,
  normalizeHostUrl,
  pageCanReach,
  reachableSocketUrl,
  useHosts,
  type SavedHost,
} from "./hosts";
import { handleMemberJoined, startNetwork } from "./network";
import { peerListIgnoredIn } from "./networkState";
import { preSendAfter, usePendingSends } from "./pendingSends";
import { pushEnabled, registerPush } from "./push";
import { clearRemoteCheckpoints, nudgeRelay, receiveClose, startRelay } from "./relay";
import { deleteReplicas } from "./replicaDb";
import { Connection, PROTOCOL_VERSION, ProtocolMismatchError } from "./rpc";
import { tryRestoreSelection, useSelection } from "./selection";
import { clearHostOutbox, listOutbox, replayHost, type OutboxRow, type ReplayHandlers } from "./sendOutbox";
import { forgetHost, rememberedHosts, rememberHost, replicas, syncCloses } from "./sessionCache";
import { machineOf, useAppStore } from "./store";

/**
 * Multi-host runtime pool. Every paired desktop host (plus the local in-process host on desktop) maintains its own
 * live WebSocket simultaneously. Sessions, projects, settings, and peer-discovery events merge into `useAppStore`
 * while every RPC routes to the session's owning host.
 */

export interface Runtime {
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
  platform: Platform;
  resyncing: Promise<void> | null;
  /** A resync asked for while one was running, which may have read the host before what it was asked for. */
  resyncAgain: boolean;
  /** Whether the queued follow-up resync must skip conditional `ifSeq` and request a full snapshot. */
  resyncFull: boolean;
  probingAuth: boolean;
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

let helloTook = 0;

/** How long the first host to answer took over its hello, in ms: what the link is like. 0 before any did. */
export const firstHelloMs = (): number => helloTook;

/** Every host's events, applied in one store commit per animation frame (`eventBatch.ts`). */
const hostEvents = createEventBatcher(
  (hostId, event) => {
    routeEvent(event, hostId);
    if (event.type === "notify") notify(event.title, event.body, event.kind, event.threadId);
    if (event.type === "closeChange") receiveClose(event.change, hostId);
    if (event.type === "memberJoined") handleMemberJoined(event.member, hostId);
    if (event.type === "replicasChanged") nudgeRelay(true);
    else if (event.type === "thread" || event.type === "threadRemoved") nudgeRelay(false);
  },
  (batch) => {
    routeEvents(batch);
    let replicasChanged = false;
    let threadsChanged = false;
    for (const { hostId, event } of batch) {
      if (event.type === "notify") notify(event.title, event.body, event.kind, event.threadId);
      if (event.type === "closeChange") receiveClose(event.change, hostId);
      if (event.type === "memberJoined") handleMemberJoined(event.member, hostId);
      if (event.type === "replicasChanged") replicasChanged = true;
      if (event.type === "thread" || event.type === "threadRemoved") threadsChanged = true;
    }
    if (replicasChanged) nudgeRelay(true);
    else if (threadsChanged) nudgeRelay(false);
  },
);

function helloFailed(entry: MountedHost, error: unknown, context: string): void {
  const store = useAppStore.getState();
  if (error instanceof ProtocolMismatchError) {
    entry.connection.close();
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
    store.setEnvironmentError(
      entry.realId,
      `This client uses protocol ${PROTOCOL_VERSION}, but the host uses ${error.hostVersion}.`,
    );
    lazyToast.error("Update m4code", {
      description: `This client uses protocol ${PROTOCOL_VERSION}, but the host uses ${error.hostVersion}.`,
    });
  } else {
    // Say why the host is not coming up, until it connects and welcomes us again.
    store.setEnvironmentError(entry.realId, messageOf(error));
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

async function reloadHost(entry: MountedHost, full = false): Promise<void> {
  const early: Sequenced[] = [];
  entry.early = early;
  const before = useAppStore.getState();
  const prevEnv = before.environments[entry.realId];
  const conditional =
    !full && prevEnv?.welcome !== null && prevEnv?.bootId && prevEnv.lastSeq !== undefined && prevEnv.lastSeq !== null
      ? { ifBootId: prevEnv.bootId, ifSeq: prevEnv.lastSeq }
      : undefined;
  const asked = performance.now();
  const welcomePromise = api
    .hello(
      {
        clientKind: entry.platform.kind,
        clientId: clientId(),
        deviceName: deviceName(entry.platform),
      },
      entry.realId,
      conditional,
    )
    .finally(() => {
      entry.early = null;
    });
  // Pipeline `threads.get` right behind `host.hello` when this host's id and open threads are already known.
  // The host runs both in its serialized "following" lane, so `host.hello` applies capabilities and sends `Welcome`
  // before `threads.get` runs, saving a full network round-trip on reconnect/resync.
  const preloadedIds =
    entry.realId === LOCAL_SLOT
      ? []
      : before.openThreads.filter((id) => before.threadHosts[id] === entry.realId);
  const preloads = preloadedIds.map((id) => loadThread(id, { refresh: true }));
  for (const pending of preloads) void pending.catch(() => undefined);
  const welcome = await welcomePromise;
  const helloMs = performance.now() - asked;
  helloTook ||= helloMs;
  entry.connection.noteHelloMs(helloMs);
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
  // The window's own host is the desktop shell's to report: it knows the OS focus and idle state, which the page
  // cannot see, so the renderer never speaks for it.
  if (typeof document !== "undefined" && !entry.isLocal) {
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
  // The direct connection takes over from any relay subscription naming this host; sticky terminals keep theirs.
  unsubscribeLiveTarget(entry.realId);
  // The host answers from before it sent these, so the welcome just put older rows over them.
  for (const event of early) if (event.seq > welcome.seq) routeEvent(event, entry.realId);
  // Terminals a previous window stored come back when this host resumes them: the capability and the setting
  // together say so. Tabs whose owner has not welcomed yet stay stored for their own welcome.
  const helloSettings = welcome.settings;
  const resumesTerminals =
    welcome.host.capabilities.includes("terminal-resume-v1") &&
    helloSettings !== null &&
    typeof helloSettings === "object" &&
    !Array.isArray(helloSettings) &&
    (helloSettings as Record<string, unknown>).auto_resume_on_startup === true;
  useTerminals.getState().restoreFor(entry.realId, resumesTerminals, entry.isLocal);
  // The welcome may have renamed the environment id; keep the new-session target on the same host.
  if (entry.slotId !== entry.realId) useNewSessionTarget.getState().remapHost(entry.slotId, entry.realId);
  entry.slotId = entry.realId;
  if (!welcome.threadsUnchanged) void syncCloses(entry.realId, welcome.threads, api.triageThread);
  tryRestoreSelection();
  // Sends persisted while this host was unreachable go out now that it has answered, in their original order.
  void replayHost(entry.realId, outboxReplayHandlers()).catch(() => undefined);

  // Re-fetch any open conversations owned by this host (subscriptions are per-socket), skipping those already
  // pipelined alongside `host.hello`.
  const store = useAppStore.getState();
  const already = new Set(preloadedIds);
  const remainingOpen = store.openThreads.filter((id) => store.threadHosts[id] === entry.realId && !already.has(id));
  await Promise.all([...preloads, ...remainingOpen.map((id) => loadThread(id, { refresh: true }))]);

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

/** Reloads the open conversations of a host whose relay says its event stream was resynced. */
function resyncProxiedHost(hostId: string): void {
  const store = useAppStore.getState();
  for (const id of store.openThreads) {
    if (store.threadHosts[id] === hostId) void loadThread(id, { refresh: true }).catch(() => undefined);
  }
}

function resyncHost(entry: MountedHost, full = false): Promise<void> {
  if (entry.resyncing !== null) {
    entry.resyncAgain = true;
    if (full) entry.resyncFull = true;
    return entry.resyncing;
  }
  let nextFull = full;
  entry.resyncing = (async () => {
    // One more pass for a resync asked for mid-way: the pass running may already hold a snapshot from before it.
    do {
      entry.resyncAgain = false;
      const runFull = nextFull;
      nextFull = false;
      entry.resyncFull = false;
      await reloadHost(entry, runFull);
      if (entry.resyncFull) nextFull = true;
    } while (entry.resyncAgain && findMounted(entry.realId) === entry);
  })().finally(() => {
    entry.resyncing = null;
    entry.resyncAgain = false;
    entry.resyncFull = false;
  });
  return entry.resyncing;
}

/**
 * Puts a refused outbox row's document back where its writer is: the composer on screen, or the saved draft of the
 * thread it belongs to. A send whose thread is gone, and a session start that never happened, go back to the box
 * that starts a new session.
 */
function restoreRefusedDoc(row: OutboxRow): void {
  const doc = row.doc;
  if (typeof doc !== "object" || doc === null || !Array.isArray((doc as { content?: unknown }).content)) return;
  const content = doc as JSONContent;
  const drafts = localDrafts();
  const selected = useSelection.getState().threadId;
  const threadId =
    row.threadId !== null && useAppStore.getState().threads[row.threadId] !== undefined ? row.threadId : null;
  if (selected === threadId) {
    useComposerDraft.getState().insert(threadId ?? NEW_SESSION_DRAFT, { kind: "message", doc: content });
    return;
  }
  writeDraft(drafts, threadId, addToDraft(readDraft(drafts, threadId), content.content ?? [], true));
}

/**
 * What replaying the durable outbox does with each row's outcome: settle the optimistic bubble, land a started
 * session on the thread the host made, and put a refused document back in the composer it came from.
 */
export function outboxReplayHandlers(): ReplayHandlers {
  const afterFor = (row: OutboxRow) => {
    const detail = row.threadId === null ? undefined : useAppStore.getState().details[row.threadId];
    return preSendAfter(row, detail?.entries, detail?.entryTimestamps);
  };
  return {
    beforeSend: afterFor,
    onSent: (row, result, after) => {
      usePendingSends.getState().markDispatched(row.commandId, after ?? afterFor(row));
      if (row.method !== "threads.create" || row.provisionalKey === null) return;
      const id = (result as { id?: unknown } | null)?.id;
      if (typeof id !== "string") return;
      // The welcome may not have listed the thread the host just made; put it on the board before selection follows.
      if (useAppStore.getState().threads[id] === undefined) {
        useAppStore.getState().applyEnvironmentEvent(row.hostId, { type: "thread", seq: 0, thread: result as ThreadSummary });
      }
      useNewSessionTarget.getState().clearPicked();
      const ownsHome = usePendingSends.getState().starting?.key === row.provisionalKey;
      usePendingSends.getState().land(row.provisionalKey, id);
      if (ownsHome && useSelection.getState().threadId === null) useSelection.getState().select(id);
    },
    onRefused: (row, error) => {
      usePendingSends.getState().removeByCommandId(row.commandId);
      if (row.provisionalKey !== null) usePendingSends.getState().abandon(row.provisionalKey);
      restoreRefusedDoc(row);
      lazyToast.error(row.method === "threads.create" ? "Could not start the session" : "Could not send the message", {
        description: messageOf(error),
      });
    },
    onDeferred: (row, error) => {
      usePendingSends.getState().markError(row.commandId, messageOf(error));
    },
  };
}

/**
 * Automatically pairs and connects to reachable peers discovered through an already-connected host (e.g. when Web
 * pairs with Desktop A and A is linked to B and C, or when Desktop A links with Desktop B and B links back).
 */
async function autoConnectPeers(viaHostId: string, peers: readonly PeerSummary[]): Promise<void> {
  // A controlled computer holds no links of its own and may invent any peer list it likes.
  if (peerListIgnoredIn(useAppStore.getState().environments, viaHostId)) return;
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
      void followMove(saved, address, viaHostId);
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
 * Moves a saved desktop to the address a linked one gave, once that address answers as the same desktop. The word of a
 * peer can be out of date, and the address may be another machine's by now or lead nowhere. What is on screen stays:
 * it is the same desktop, and its welcome loads the open conversation again.
 */
async function followMove(saved: SavedHost, address: string, viaHostId?: string): Promise<void> {
  if (viaHostId !== undefined && peerListIgnoredIn(useAppStore.getState().environments, viaHostId)) return;
  connectingPeers.add(saved.id);
  try {
    if (!(await answersAs(address, saved.id))) return;
    // Removed, moved or back at its old address while the new one was asked.
    if (useHosts.getState().hosts.find((host) => host.id === saved.id)?.url !== saved.url) return;
    const entry = findMounted(saved.id);
    if (entry !== undefined && entry.connection.getStatus() !== "offline") return;
    if (entry !== undefined) dropConnection(entry);
    const moved = { ...saved, url: address };
    useHosts.getState().addHost(moved);
    connectSavedHost(moved);
  } finally {
    connectingPeers.delete(saved.id);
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
  if (peerListIgnoredIn(useAppStore.getState().environments, viaHostId)) return false;
  if (findMounted(peerHostId)) return true;
  if (connectingPeers.has(peerHostId)) {
    if (!silent) lazyToast.message("Already connecting to that desktop…");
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
      lazyToast.error(title, { description });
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
    const outcome = await pair(normalized.wsUrl, invite.code, label, { id: invite.hostId, name: invite.hostName });
    if (!outcome.ok) return fail(`Could not connect to ${invite.hostName}`, outcome.message);
    peerBackoff.delete(peerHostId);
    useHosts.getState().addHost(outcome.host);
    connectSavedHost(outcome.host);
    return true;
  } catch (error) {
    return fail("Could not connect to that desktop", messageOf(error));
  } finally {
    connectingPeers.delete(peerHostId);
  }
}

function mountHost(
  platform: Platform,
  { id, ...host }: { id: string; name: string; url: string; token: string | null; isLocal: boolean },
): void {
  if (findMounted(id)) return;

  const { name, url, token, isLocal } = host;
  const connection = new Connection({ url, token });
  const entry: MountedHost = {
    ...host,
    slotId: id,
    realId: id,
    platform,
    connection,
    resyncing: null,
    resyncAgain: false,
    resyncFull: false,
    probingAuth: false,
    early: null,
    detach: () => {},
  };

  mounted.set(id, entry);
  registerConnection(id, connection, { url, token, primary: isLocal });
  useAppStore.getState().upsertEnvironment({
    id,
    name,
    url,
    address: url ? displayHostAddress(url) : null,
    isLocal,
    status: connection.getStatus(),
  });

  const detachStatus = connection.onStatus((status) => {
    useAppStore.getState().setEnvironmentStatus(entry.realId, status);
    // A socket's live subscriptions die with it; the next load over a relay subscribes again.
    if (status !== "open") forgetLiveRelay(entry.realId);
    if (status === "open") {
      entry.probingAuth = false;
      resyncHost(entry)
        // After the hello, which settles the host's real id: each paired host learns where this browser hears notices.
        .then(() => (entry.isLocal ? undefined : registerPush(entry.realId)))
        .catch((error: unknown) => helloFailed(entry, error, "host.hello"));
      return;
    }
    if (status === "offline") {
      // A host that gave up says why, unless a specific failure already did. A mere reconnecting blip stays
      // quiet so the banner's grace period can hide it.
      const env = useAppStore.getState().environments[entry.realId];
      if (env !== undefined && !env.lastError) {
        useAppStore.getState().setEnvironmentError(entry.realId, "Cannot reach this computer.");
      }
    }
    // It may have moved. The desktops linked to it said so in a peer list that came while this socket was still trying,
    // and send no other until something changes, so what they last said is read again now that it gave up.
    if (!entry.isLocal && status === "offline") {
      for (const env of Object.values(useAppStore.getState().environments)) {
        if (env.id !== entry.realId && env.status === "open") void autoConnectPeers(env.id, env.peers);
      }
    }
    // Check if a remote host revoked our pairing token so we don't spin forever on a 401.
    if (!entry.isLocal && (status === "reconnecting" || status === "offline") && !entry.probingAuth) {
      entry.probingAuth = true;
      void isUnpaired(entry.url, entry.token)
        .then((refused) => {
          if (!refused || findMounted(entry.realId) !== entry) return;
          useAppStore.getState().setEnvironmentError(entry.realId, "Pairing was revoked on that machine.");
          // It may have been off while this client was removed and paired again: then its network lets it back in here.
          const renew = useHosts.getState().renewableIds.includes(entry.realId);
          if (!renew) {
            lazyToast.error(`Disconnected from ${entry.name}`, {
              description: "Pairing was revoked on that machine.",
            });
          }
          // Dismissed as well: re-pairing through a linked peer on the next peers event would undo the revoke.
          void disconnectHost(entry.realId, "revoked").then(() => {
            if (!renew) return;
            for (const env of Object.values(useAppStore.getState().environments)) {
              if (env.status === "open") void autoConnectPeers(env.id, env.peers);
            }
          });
        })
        .catch(() => {})
        .finally(() => {
          entry.probingAuth = false;
        });
    }
  });

  const detachEvents = connection.onEvent((method, params) => {
    if (method === "mesh.event") {
      // A relay's proxied event belongs to the target host, not to the relay that carried it: the surfaces
      // (terminals, language servers) hear it as a normal event of that host, and what the open conversations
      // need lands in the store under it. Workspace summaries are left out: applying them would fabricate an
      // environment for a host this client is not connected to — they keep coming through the relay's own
      // peer lists instead.
      const mesh = params as { hostId?: unknown; event?: unknown };
      if (typeof mesh.hostId === "string" && typeof mesh.event === "object" && mesh.event !== null) {
        const event = mesh.event as Event;
        for (const listener of eventListeners) listener("event", event, mesh.hostId);
        if (
          detailThreadId(event) !== null ||
          event.type === "terminal" ||
          event.type === "terminalExit" ||
          event.type === "lsp" ||
          event.type === "notify"
        ) {
          hostEvents.push(mesh.hostId, event);
        }
      }
      return;
    }
    if (method === "mesh.resync") {
      // The relay's link to the target dropped and was remade: reload what this client shows of that host.
      const mesh = params as { hostId?: unknown };
      if (typeof mesh.hostId === "string") {
        resyncProxiedHost(mesh.hostId);
        // Surfaces holding a live window into that host (a relayed terminal, say) hear the resync as a
        // notification of the target host, so a stream that gapped reattaches and recovers what it missed.
        for (const listener of eventListeners) listener(method, params, mesh.hostId);
      }
      return;
    }
    for (const listener of eventListeners) {
      listener(method, params, entry.realId);
    }
    if (method === "resync") {
      // What came before the resync lands first, so the fresh snapshot is what stays.
      hostEvents.flush();
      resyncHost(entry, true).catch((error: unknown) => helloFailed(entry, error, "resync"));
      return;
    }
    if (method !== "event") return;
    const event = params as Event;
    // `terminal` carries an optional `seq` now; only events with a required one wait for the welcome.
    if ("seq" in event && event.type !== "terminal") entry.early?.push(event);
    hostEvents.push(entry.realId, event);
    if (event.type === "peers") {
      // Apply the claims first so a dispute they start keeps both sides' peer lists out of auto-connect.
      hostEvents.flush();
      if (event.access !== "controlled") void autoConnectPeers(entry.realId, event.peers);
    }
  });

  entry.detach = () => {
    detachStatus();
    detachEvents();
  };

  connection.connect();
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
  mountHost(platform, { id: host.id, name: displayHostName(host), url: host.url, token: host.token, isLocal: false });
}

/** Lets go of a host's socket, leaving its sessions listed. */
function dropConnection(entry: MountedHost): void {
  hostEvents.flush();
  entry.detach();
  entry.connection.close();
  mounted.delete(entry.realId);
  mounted.delete(entry.slotId);
  unregisterConnection(entry.realId);
  unregisterConnection(entry.slotId);
}

function unmountHost(entry: MountedHost): void {
  dropConnection(entry);
  const selected = useSelection.getState().threadId;
  if (selected !== null && useAppStore.getState().threadHosts[selected] === entry.realId) {
    useSelection.getState().select(null);
  }
  useAppStore.getState().removeEnvironment(entry.realId);
}

/** Triggers an immediate reconnect on a mounted host whose socket is offline or backing off. */
export function reconnectHost(hostId: string): void {
  const entry = findMounted(hostId);
  if (!entry) return;
  // A user-asked reconnect overrides any quiet retry backoff this host earned.
  peerBackoff.delete(entry.realId);
  peerBackoff.delete(entry.slotId);
  entry.connection.connect();
}

/**
 * Moves a saved host's live connection to the address `updateHostUrl` just saved: the old socket is let go and a
 * fresh one opened against the new URL, while the host's listed sessions stay on screen through the switch.
 */
export function reconfigureHost(hostId: string): void {
  const saved = useHosts.getState().hosts.find((host) => host.id === hostId);
  if (saved === undefined) return;
  const entry = findMounted(hostId);
  if (entry !== undefined) {
    if (entry.isLocal) return;
    dropConnection(entry);
  }
  peerBackoff.delete(hostId);
  connectSavedHost(saved);
}

/**
 * Disconnects and removes a remote host without affecting the local host or other connected devices, and dismisses it
 * so a linked peer does not pair it again. While the socket is still open this client first revokes its own device
 * there, so the host does not keep listing a client that no longer holds the token.
 */
export async function disconnectHost(hostId: string, dismiss: true | "revoked" = true): Promise<void> {
  const entry = findMounted(hostId);
  if (entry && !entry.isLocal && entry.connection.getStatus() === "open") {
    const self = await api.devices(entry.realId).then((devices) => devices.find((device) => device.current), () => undefined);
    if (self) await api.revokeDevice(self.id, entry.realId).catch(() => undefined);
  }
  // Forgotten and dismissed before it goes, so the list it leaves behind is drawn without its sessions, which a linked
  // desktop or this client's memory would otherwise list again.
  const id = entry?.realId ?? hostId;
  useHosts.getState().removeHost(id, dismiss);
  forgetHost(id);
  clearRemoteCheckpoints(id);
  void clearHostOutbox(id).catch(() => undefined);
  await deleteReplicas(id).catch(() => undefined);
  if (entry && !entry.isLocal) unmountHost(entry);
}

/**
 * Keeps each remote desktop's sessions as this client last saw them (`sessionCache`), so they stay listed while it is
 * away. Written a moment after the lists settle, not on every event. They are kept as listed, with what other desktops
 * passed on: the next start paints these before the replicas load, and would otherwise show a session closed since as
 * open, then close it again.
 */
function rememberSessions(): () => void {
  const DEBOUNCE_MS = 2000;
  const MAX_WAIT_MS = 10_000;
  let timer: number | undefined;
  let deadline: number | null = null;
  const save = () => {
    timer = undefined;
    deadline = null;
    const state = useAppStore.getState();
    const environments = Object.values(state.environments);
    // A desktop this client disconnected from is not listed, which says nothing of its sessions.
    const dismissed = useHosts.getState().dismissedPeerIds;
    // Every listed session under its owner in one pass, instead of rescanning all threads for every host.
    const byHost = new Map<string, ThreadSummary[]>();
    for (const thread of Object.values(state.threads)) {
      const hostId = state.threadHosts[thread.id];
      if (hostId === undefined) continue;
      const list = byHost.get(hostId);
      if (list === undefined) byHost.set(hostId, [thread]);
      else list.push(thread);
    }
    for (const id of new Set([...Object.keys(state.environments), ...Object.keys(rememberedHosts())])) {
      const env = state.environments[id];
      const name = env?.welcome ? env.name : rememberedHosts()[id]?.name;
      if (env?.isLocal || name === undefined || dismissed.includes(id)) continue;
      rememberHost(id, name, byHost.get(id) ?? [], machineOf(state, id));
    }
    // A desktop nothing names any more (removed, or back under a new id) would stay listed as offline for good.
    // Wait until every mounted host has reported its peers before pruning, so an offline or slow startup cannot
    // discard cached peer sessions or pending close decisions.
    if (environments.length === 0 || environments.some((env) => env.welcome === null)) return;
    const known = new Set([
      ...useHosts.getState().hosts.map((host) => host.id),
      ...environments.flatMap((env) => [
        env.id,
        ...(peerListIgnoredIn(useAppStore.getState().environments, env.id)
          ? []
          : env.peers.map((peer) => peer.hostId)),
      ]),
    ]);
    const cachedHosts = new Set([...Object.keys(rememberedHosts()), ...Array.from(replicas.values(), (row) => row.hostId)]);
    for (const id of cachedHosts) if (!known.has(id)) {
      forgetHost(id);
      clearRemoteCheckpoints(id);
      // The durable outbox is NOT cleared here: a peer list that flickers must not silently destroy unsent
      // messages. Only an explicit disconnectHost wipes a host's outbox.
      void deleteReplicas(id).catch(() => undefined);
    }
  };
  const flush = () => {
    if (timer === undefined) return;
    const pending = timer;
    save();
    window.clearTimeout(pending);
  };
  const unsubscribe = useAppStore.subscribe((state, previous) => {
    // A debounce with a deadline: churn resets the short wait, but continuous streaming cannot postpone the save forever.
    if (state.environments !== previous.environments || state.threads !== previous.threads) {
      const now = Date.now();
      if (deadline === null) deadline = now + MAX_WAIT_MS;
      window.clearTimeout(timer);
      timer = window.setTimeout(save, Math.max(0, Math.min(DEBOUNCE_MS, deadline - now)));
    }
  });
  window.addEventListener("pagehide", flush);
  return () => {
    unsubscribe();
    window.removeEventListener("pagehide", flush);
    flush();
  };
}

/**
 * Whether the user is looking at the app, which is what the host's `host.visibility` means for the clients that
 * report it: it holds web push back while any client is in use. A desktop window stays `visible` behind other apps,
 * so it counts only while focused; otherwise an open desktop window would keep every notice off the phone. The
 * window's own host is not reported from here at all — the desktop shell reports it from the OS focus and idle
 * state, which the page cannot see — so this speaks only for remote hosts and browser clients.
 */
export function inUse(): boolean {
  return document.visibilityState === "visible" && document.hasFocus();
}

/** How long the app may be out of sight before coming back reloads every host, rather than trusting its socket. */
export const RESUME_RELOAD_AFTER_MS = 10_000;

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
  // A rejected start is not cached: a transient boot failure must not poison every later call.
  starting ??= start().catch((error: unknown) => {
    starting = null;
    throw error;
  });
  return starting;
}

async function start(): Promise<Runtime> {
  const platform = await getPlatform();
  runtimePlatform = platform;

  if (platform.kind === "desktop") {
    const local = await platform.connection();
    mountHost(platform, {
      id: LOCAL_SLOT,
      name: "This computer",
      url: local.url,
      token: local.token,
      isLocal: true,
    });
  }
  for (const saved of useHosts.getState().hosts) {
    mountHost(platform, { id: saved.id, name: displayHostName(saved), url: saved.url, token: saved.token, isLocal: false });
  }
  if (mounted.size === 0) {
    useAppStore.setState({ status: "offline" });
  }
  // Sends persisted in the durable outbox while the app was closed come back as optimistic bubbles and a starting
  // view before any host answers; each host's replay, wired in `reloadHost`, sends them once it welcomes us.
  void listOutbox()
    .then((rows) => usePendingSends.getState().hydrate(rows))
    .catch(() => undefined);

  // A phone freezes a backgrounded page's sockets; on its way back every host's socket proves it is alive or is
  // replaced, instead of the conversation sitting stale until the silence check notices. Also tell every host
  // whether the app is in use so it skips web push while the user is already looking at it.
  const away = createAwayClock(() => Date.now());
  away.visible(document.visibilityState === "visible");
  /** Repeated `focus` events inside this window collapse into one connection check. */
  const FOCUS_CHECK_THROTTLE_MS = 2_000;
  let lastFocusCheck = 0;
  const reportAttention = () => {
    const using = inUse();
    for (const [hostId, entry] of mounted) {
      // The desktop shell reports the window's own host itself, from the OS focus and idle state; the page only
      // speaks for remote hosts and browser clients, whose hosts have no shell of theirs to ask.
      if (entry.isLocal) continue;
      void api.setVisibility(using, hostId).catch(() => {});
    }
  };
  const reportVisibility = () => {
    const visible = document.visibilityState === "visible";
    const wasAway = away.visible(visible);
    reportAttention();
    if (!visible) return;
    for (const entry of mounted.values()) {
      // Back after a while on a socket that still looks open: reload only once the resume ping proves the socket is
      // alive. If it is dead, `check()` replaces it and `onopen` runs `resyncHost` once instead of twice.
      entry.connection.check(
        undefined,
        wasAway
          ? () => {
              if (findMounted(entry.realId) === entry) {
                resyncHost(entry).catch((error: unknown) => helloFailed(entry, error, "resync on resume"));
              }
            }
          : undefined,
      );
    }
    nudgeRelay(true);
  };
  const reportFocus = () => {
    reportAttention();
    if (document.visibilityState !== "visible") return;
    // A wake storm fires focus again and again; one check every couple of seconds is plenty, and `check()` itself
    // keeps a down host's backoff clock rather than resetting it.
    const now = Date.now();
    if (now - lastFocusCheck < FOCUS_CHECK_THROTTLE_MS) return;
    lastFocusCheck = now;
    for (const entry of mounted.values()) entry.connection.check();
  };
  const reportOffline = () => {
    // The browser says the network is gone: every remote host reads offline at once, through the connection's own
    // status listener, instead of waiting out the silence limit. The window's own host does not need the network,
    // so the desktop shell remains its reporter.
    for (const entry of mounted.values()) {
      if (!entry.isLocal) entry.connection.goOffline();
    }
  };
  const restored = (event: PageTransitionEvent) => {
    if (event.persisted) reportVisibility();
  };
  document.addEventListener("visibilitychange", reportVisibility);
  window.addEventListener("pageshow", restored);
  window.addEventListener("online", reportVisibility);
  window.addEventListener("offline", reportOffline);
  window.addEventListener("focus", reportFocus);
  window.addEventListener("blur", reportAttention);
  const detachBadge = platform.kind === "desktop" ? () => {} : installAppBadge();
  const detachMemory = rememberSessions();
  const detachRelay = startRelay();
  const detachNetwork = startNetwork();
  const detachFollow = followClosed();

  const runtime: Runtime = {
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
      window.removeEventListener("offline", reportOffline);
      window.removeEventListener("focus", reportFocus);
      window.removeEventListener("blur", reportAttention);
      detachBadge();
      detachRelay();
      detachNetwork();
      detachFollow();
      detachMemory();
      for (const entry of mounted.values()) {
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

function notify(title: string, body: string, kind: NotifyKind, threadId: string | null): void {
  // The desktop shell shows `notify` events itself while its window is unfocused; showing them here too doubles them.
  if (runtimePlatform === null || runtimePlatform.kind === "desktop") return;
  if (kind === "info") return;
  // Don't pop notifications on mobile/web while the app is open in the foreground.
  if (typeof document !== "undefined" && document.visibilityState === "visible") return;
  // With push on, every host pushes this notice too, and the worker shows that one.
  if (pushEnabled()) return;
  runtimePlatform.notify(title, body, threadId).catch(() => {
    // A refused notification must never take the app down.
  });
}
