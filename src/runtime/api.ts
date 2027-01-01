import type { Architecture } from "@/protocol/Architecture";
import type { CloseChange } from "@/protocol/CloseChange";
import type { CodeSymbol } from "@/protocol/CodeSymbol";
import type { ConversationCheckpoint } from "@/protocol/ConversationCheckpoint";
import type { CreateThread } from "@/protocol/CreateThread";
import type { Device } from "@/protocol/Device";
import type { DirEntry } from "@/protocol/DirEntry";
import type { EditorChoice } from "@/protocol/EditorChoice";
import type { FileDiff } from "@/protocol/FileDiff";
import type { GitStatus } from "@/protocol/GitStatus";
import type { Harness } from "@/protocol/Harness";
import type { Pairing } from "@/protocol/Pairing";
import type { NetworkAccess } from "@/protocol/NetworkMember";
import type { PeerInvite } from "@/protocol/PeerInvite";
import type { PeerSummary } from "@/protocol/PeerSummary";
import type { Permission } from "@/protocol/Permission";
import type { Project } from "@/protocol/Project";
import type { Replica } from "@/protocol/Replica";
import type { RepoSkillInfo } from "@/protocol/RepoSkillInfo";
import type { SendMessage } from "@/protocol/SendMessage";
import type { JsonValue } from "@/protocol/serde_json/JsonValue";
import type { SkillCatalogEntry } from "@/protocol/SkillCatalogEntry";
import type { SkillInfo } from "@/protocol/SkillInfo";
import type { SkillsUpdateResult } from "@/protocol/SkillsUpdateResult";
import type { SystemChecks } from "@/protocol/SystemChecks";
import type { TailscaleCheck } from "@/protocol/TailscaleCheck";
import type { TerminalInfo } from "@/protocol/TerminalInfo";
import type { ThreadDetail } from "@/protocol/ThreadDetail";
import type { ThreadSummary } from "@/protocol/ThreadSummary";
import type { UpdateActionResult, UpdateState, UpdateTarget } from "@/protocol/UpdateState";
import type { UsageWindow } from "@/protocol/UsageWindow";
import type { Welcome } from "@/protocol/Welcome";
import type { StoredWorktree } from "@/protocol/StoredWorktree";
import type { WorktreeBase } from "@/protocol/WorktreeBase";
import type { WorktreeLeftovers } from "@/protocol/WorktreeLeftovers";
import type { WorktreeList } from "@/protocol/WorktreeList";
import type { WorktreeSwitch } from "@/protocol/WorktreeSwitch";

import { registerEndpointResolver } from "./endpoint";
import { needsCommandId, PROTOCOL_VERSION, ProtocolMismatchError, RpcError, type Connection } from "./rpc";
import { findLiveRelay, useAppStore } from "./store";
import { downloadAttachment, downloadImageFile, uploadAttachment } from "./upload";

/**
 * Every host method, typed, with automatic session-level host routing.
 *
 * Multiple hosts stay connected simultaneously in `connections`. Thread-scoped calls route to the thread's owning
 * host, project-scoped calls route to the project's owning host, terminal calls route to the host that spawned the
 * PTY, and cwd-scoped calls default to the active session's (or new-session composer's) target host.
 */

export interface ConnectionEntry {
  connection: Connection;
  url: string;
  token: string | null;
}

/** The route a terminal's calls take: its host directly, or stuck on the relay that opened it. */
export interface TerminalRoute {
  hostId: string;
  viaHostId?: string;
  liveId?: string;
}

/** A live subscription one relay holds for this client on a target host, and the virtual client it binds. */
export interface LiveSubscription {
  viaHostId: string;
  targetHostId: string;
  subscriptionId: string;
  liveId: string;
}

const hotData = import.meta.hot?.data as
  | {
      connections?: Map<string, ConnectionEntry>;
      defaultHostId?: string | null;
      terminalHosts?: Map<string, string | TerminalRoute>;
      liveSubscriptions?: Map<string, LiveSubscription>;
    }
  | undefined;

const connections: Map<string, ConnectionEntry> = hotData?.connections ?? new Map();
/**
 * The route each terminal id's calls take, latched when it opens and kept across disconnects: a detachable PTY
 * survives its socket, so only an explicit close or exit (not a dropped connection) forgets the routing. A
 * terminal opened through a relay stays on that relay even when a direct socket to its host opens later — the
 * PTY belongs to the relay's virtual client there, and moving it would orphan the shell.
 */
const terminalHosts: Map<string, TerminalRoute> = new Map();
if (hotData?.terminalHosts) {
  for (const [id, owner] of hotData.terminalHosts) {
    terminalHosts.set(id, typeof owner === "string" ? { hostId: owner } : owner);
  }
}
/** The live subscriptions this client holds through relays, keyed by relay and target host. */
const liveKey = (viaHostId: string, targetHostId: string): string => `${viaHostId}\u0000${targetHostId}`;
const liveSubscriptions: Map<string, LiveSubscription> = hotData?.liveSubscriptions ?? new Map();
let defaultHostId: string | null = hotData?.defaultHostId ?? null;

function syncHot(): void {
  if (!import.meta.hot) return;
  import.meta.hot.data.connections = connections;
  import.meta.hot.data.defaultHostId = defaultHostId;
  import.meta.hot.data.terminalHosts = terminalHosts;
  import.meta.hot.data.liveSubscriptions = liveSubscriptions;
}

export function registerConnection(
  hostId: string,
  connection: Connection,
  meta: { url: string; token: string | null; primary?: boolean },
): void {
  connections.set(hostId, { connection, url: meta.url, token: meta.token });
  if (meta.primary || defaultHostId === null || !connections.has(defaultHostId)) {
    defaultHostId = hostId;
  }
  syncHot();
}

export function rekeyConnection(oldId: string, newId: string): void {
  if (oldId === newId) return;
  const entry = connections.get(oldId);
  if (!entry) return;
  connections.delete(oldId);
  connections.set(newId, entry);
  if (defaultHostId === oldId) defaultHostId = newId;
  for (const [termId, route] of terminalHosts.entries()) {
    if (route.hostId === oldId) terminalHosts.set(termId, { ...route, hostId: newId });
    else if (route.viaHostId === oldId) terminalHosts.set(termId, { ...route, viaHostId: newId });
  }
  // Snapshot: the loop rekeys the map it iterates.
  const subs = [...liveSubscriptions.values()];
  for (const sub of subs) {
    if (sub.viaHostId !== oldId && sub.targetHostId !== oldId) continue;
    liveSubscriptions.delete(liveKey(sub.viaHostId, sub.targetHostId));
    const rekeyed: LiveSubscription = {
      ...sub,
      viaHostId: sub.viaHostId === oldId ? newId : sub.viaHostId,
      targetHostId: sub.targetHostId === oldId ? newId : sub.targetHostId,
    };
    liveSubscriptions.set(liveKey(rekeyed.viaHostId, rekeyed.targetHostId), rekeyed);
  }
  syncHot();
}

export function unregisterConnection(hostId: string): void {
  connections.delete(hostId);
  if (defaultHostId === hostId) {
    defaultHostId = connections.keys().next().value ?? null;
  }
  // A terminal's latched route survives its socket: a detachable PTY outlives the connection that opened it,
  // so only an explicit close or exit (closeTerminal, forgetTerminal) forgets the routing. A socket's
  // subscriptions die with it; terminals latched to it as a relay keep their latch and fall back to a direct
  // route until it returns.
  forgetLiveRelay(hostId);
  syncHot();
}

export function connectedHostIds(): string[] {
  return [...connections.keys()];
}

export function activeSessionHostId(): string | null {
  const state = useAppStore.getState();
  if (state.activeSessionHostId && connections.has(state.activeSessionHostId)) {
    return state.activeSessionHostId;
  }
  if (state.primaryHostId && connections.has(state.primaryHostId)) {
    return state.primaryHostId;
  }
  return defaultHostId;
}

export function hostForThread(id: string): string | null {
  const owner = useAppStore.getState().threadHosts[id];
  // A session of a desktop this client is not connected to belongs to no connection here, never to whichever is open.
  if (owner) return owner;
  return activeSessionHostId();
}

function hostForProject(id: string): string | null {
  const owner = useAppStore.getState().projectHosts[id];
  if (owner && connections.has(owner)) return owner;
  return activeSessionHostId();
}

function resolveTarget(hostId?: string | null): ConnectionEntry | null {
  if (hostId) {
    // An explicit host never silently falls back to another desktop's connection.
    return connections.get(hostId) ?? null;
  }
  const primaryId = useAppStore.getState().primaryHostId;
  const fallback =
    (primaryId ? connections.get(primaryId) : undefined) ??
    (defaultHostId ? connections.get(defaultHostId) : undefined) ??
    connections.values().next().value;
  return fallback ?? null;
}

export function getConnection(hostId?: string | null): Connection | null {
  return resolveTarget(hostId)?.connection ?? null;
}

export function getConnectionEndpoint(hostId?: string | null): { url: string; token: string | null } | null {
  const target = resolveTarget(hostId ?? activeSessionHostId());
  if (!target || !target.url) return null;
  return { url: target.url, token: target.token };
}

registerEndpointResolver(getConnectionEndpoint);

/** Method areas that may cross a live relay, matching the host's `mesh.call` allowlist (host/peers/proxy.ts). */
const PROXYABLE_PREFIXES = [
  "threads.",
  "message.",
  "queue.",
  "approval.",
  "question.",
  "files.",
  "fs.",
  "git.",
  "worktrees.",
  "github.",
  "lsp.",
  "terminal.",
  "checks.",
  "architecture.",
] as const;
/** Method areas that never cross a relay, spelled out as the host spells them. */
const NEVER_PROXYABLE_PREFIXES = [
  "devices.",
  "peers.",
  "settings.",
  "projects.",
  "update.",
  "harness.",
  "platform.",
  "replicas.",
  "push.",
  "mesh.",
  "host.",
  "skills.",
  "insight.",
  "usage.",
  "intelligence.",
] as const;

/** Whether `method` may be routed through a live relay's `mesh.call`; everything else stays direct. */
export function canProxyMethod(method: string): boolean {
  return (
    !NEVER_PROXYABLE_PREFIXES.some((prefix) => method.startsWith(prefix)) &&
    PROXYABLE_PREFIXES.some((prefix) => method.startsWith(prefix))
  );
}

/**
 * Inner calls whose replay after a drop would corrupt state (one request per keystroke). rpc.ts keeps no
 * `UNREPEATABLE` entry for `mesh.call` itself, so these go out marked durable: a drop rejects them instead of
 * requeueing a stale replay, exactly as the same call direct behaves.
 */
const MESH_NO_REPLAY = new Set(["terminal.input", "terminal.resize", "terminal.attach", "lsp.send"]);

/** Whether the method's output streams back over the relay's live subscription, binding to its `liveId`. */
const streamsLive = (method: string): boolean => method.startsWith("terminal.") || method.startsWith("lsp.");

/**
 * One call to `targetHostId` through the relay `viaHostId`. The inner params travel inside `params`: the relay
 * keeps no receipt of its own for `mesh.call`, so the target host claims the inner call's receipt — a mutating
 * call therefore carries its own `commandId` among them, and a drop-retry through the relay replays the first
 * result instead of running the mutation twice on the target.
 */
function meshCall<T>(
  viaHostId: string,
  targetHostId: string,
  method: string,
  params: Record<string, unknown>,
  options?: { durable?: boolean },
  latchedLiveId?: string,
): Promise<T> {
  const via = connections.get(viaHostId);
  if (via === undefined) {
    return Promise.reject(new Error(`cannot call ${method}: the relay host is not connected`));
  }
  const liveId = streamsLive(method)
    ? (liveSubscriptions.get(liveKey(viaHostId, targetHostId))?.liveId ?? latchedLiveId)
    : undefined;
  const requestOptions = MESH_NO_REPLAY.has(method)
    ? { durable: true }
    : options?.durable !== undefined
      ? { durable: options.durable }
      : undefined;
  const innerParams =
    needsCommandId(method) && typeof params.commandId !== "string"
      ? { ...params, commandId: crypto.randomUUID() }
      : params;
  const body = { targetHostId, method, params: innerParams, ...(liveId !== undefined ? { liveId } : {}) };
  return requestOptions === undefined
    ? via.connection.request<T>("mesh.call", body)
    : via.connection.request<T>("mesh.call", body, requestOptions);
}

/** The route calls to `hostId` would take now: direct when it is open, else the live relay that reaches it. */
function routeFor(hostId: string): TerminalRoute {
  const relay = findLiveRelay(hostId);
  if (relay !== null && connections.has(relay.viaHostId)) {
    return {
      hostId,
      viaHostId: relay.viaHostId,
      liveId: liveSubscriptions.get(liveKey(relay.viaHostId, hostId))?.liveId,
    };
  }
  return { hostId };
}

/** Calls on a latched route: a proxied terminal stays on its relay even after a direct socket opens. */
function callRoute<T>(route: TerminalRoute, method: string, params: Record<string, unknown>): Promise<T> {
  if (route.viaHostId !== undefined && connections.has(route.viaHostId)) {
    return meshCall<T>(route.viaHostId, route.hostId, method, params, undefined, route.liveId);
  }
  return call<T>(method, params, route.hostId);
}

export interface MeshSubscribeOptions {
  threadIds?: string[];
  workspace?: boolean;
  appends?: boolean;
  lazyImages?: boolean;
}

export interface MeshSubscribeResult {
  subscriptionId: string;
  bootId: string;
  seq: number;
  liveId: string;
}

const sameIds = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((id, index) => id === b[index]);

function sameSubscribeOptions(a: MeshSubscribeOptions, b: MeshSubscribeOptions): boolean {
  return (
    sameIds(a.threadIds ?? [], b.threadIds ?? []) &&
    a.workspace === b.workspace &&
    a.appends === b.appends &&
    a.lazyImages === b.lazyImages
  );
}

/** A `mesh.subscribe` on its way for one relay pair, and the options it was asked with. */
const subscribing = new Map<string, { options: MeshSubscribeOptions; promise: Promise<MeshSubscribeResult> }>();

/**
 * Subscribes this client, through the relay `viaHostId`, to the live events of `targetHostId`. Reusing the
 * subscription id the pair already holds replaces the old subscription, so updating the thread list is one
 * call. The answer's `liveId` binds terminal.* and lsp.* calls made through the relay to this virtual client,
 * so their output arrives as `mesh.event` notifications.
 *
 * Single-flight per relay pair: while a subscribe is in flight a concurrent call waits for the subscription id
 * it establishes instead of minting a second one, then issues at most one follow-up update reusing that id if
 * what it wants differs from what the in-flight call asked for. Two callers opening conversations at once thus
 * never leak a subscription or deliver duplicate `mesh.event` frames.
 */
export async function meshSubscribe(
  viaHostId: string,
  targetHostId: string,
  options: MeshSubscribeOptions = {},
): Promise<MeshSubscribeResult> {
  const via = connections.get(viaHostId);
  if (via === undefined) throw new Error("cannot subscribe: the relay host is not connected");
  const key = liveKey(viaHostId, targetHostId);
  // Single-flight: while a subscribe for this pair is in flight, wait for the subscription id it establishes
  // rather than minting a second one, then loop around — joining the follow-up now in flight, or issuing at
  // most one ourselves reusing that id — until what we want matches what is on its way.
  for (;;) {
    const pending = subscribing.get(key);
    if (pending === undefined) break;
    const established = await pending.promise;
    if (sameSubscribeOptions(pending.options, options)) return established;
  }
  const subscriptionId = liveSubscriptions.get(key)?.subscriptionId ?? crypto.randomUUID();
  const entry = { options, promise: null as unknown as Promise<MeshSubscribeResult> };
  entry.promise = via.connection
    .request<MeshSubscribeResult>("mesh.subscribe", {
      targetHostId,
      subscriptionId,
      ...(options.threadIds !== undefined ? { threadIds: options.threadIds } : {}),
      ...(options.workspace !== undefined ? { workspace: options.workspace } : {}),
      ...(options.appends !== undefined ? { appends: options.appends } : {}),
      ...(options.lazyImages !== undefined ? { lazyImages: options.lazyImages } : {}),
    })
    .then((result) => {
      liveSubscriptions.set(key, {
        viaHostId,
        targetHostId,
        subscriptionId: result.subscriptionId ?? subscriptionId,
        liveId: result.liveId,
      });
      syncHot();
      return result;
    });
  subscribing.set(key, entry);
  try {
    return await entry.promise;
  } finally {
    if (subscribing.get(key) === entry) subscribing.delete(key);
  }
}

/** Stops the live subscription the pair holds, if any; best-effort, since the relay may already be gone. */
export function meshUnsubscribe(viaHostId: string, targetHostId: string): void {
  const key = liveKey(viaHostId, targetHostId);
  const sub = liveSubscriptions.get(key);
  if (sub === undefined) return;
  liveSubscriptions.delete(key);
  syncHot();
  const via = connections.get(viaHostId);
  if (via !== undefined) {
    void via.connection.request("mesh.unsubscribe", { subscriptionId: sub.subscriptionId }).catch(() => undefined);
  }
}

/** The live subscription a relay holds for a target host, when one is active. */
export function liveSubscription(viaHostId: string, targetHostId: string): LiveSubscription | null {
  return liveSubscriptions.get(liveKey(viaHostId, targetHostId)) ?? null;
}

/** Whether any terminal is latched to a proxied route to `targetHostId`, whose output still needs its subscription. */
export function hasProxiedTerminals(targetHostId: string): boolean {
  for (const route of terminalHosts.values()) {
    if (route.hostId === targetHostId && route.viaHostId !== undefined) return true;
  }
  return false;
}

/** Makes sure the relay holds a live subscription for the target, so proxied terminal and lsp output has a way back. */
async function ensureLiveSubscription(viaHostId: string, targetHostId: string): Promise<void> {
  if (liveSubscription(viaHostId, targetHostId) !== null) return;
  const state = useAppStore.getState();
  const threadIds = state.openThreads.filter((id) => state.threadHosts[id] === targetHostId);
  await meshSubscribe(viaHostId, targetHostId, { threadIds });
}

/**
 * A direct connection to `targetHostId` took over: drop every relay subscription naming it, best-effort.
 * A subscription still streaming a proxied terminal's output stays — that shell belongs to the relay's
 * virtual client and never moves to the direct socket.
 */
export function unsubscribeLiveTarget(targetHostId: string): void {
  if (hasProxiedTerminals(targetHostId)) return;
  // Snapshot: meshUnsubscribe deletes from the map being iterated.
  const subs = [...liveSubscriptions.values()];
  for (const sub of subs) {
    if (sub.targetHostId === targetHostId) meshUnsubscribe(sub.viaHostId, targetHostId);
  }
}

/** Forgets every subscription a relay held: its socket went away, and a socket's subscriptions die with it. */
export function forgetLiveRelay(viaHostId: string): void {
  // Snapshot: the loop deletes from the map it iterates.
  const entries = [...liveSubscriptions];
  for (const [key, sub] of entries) {
    if (sub.viaHostId === viaHostId) liveSubscriptions.delete(key);
  }
  syncHot();
}

/** One JSON-RPC call; a feature area adds its own methods in its own module rather than here. */
export function call<T>(
  method: string,
  params: Record<string, unknown> = {},
  hostId?: string | null,
  options?: { durable?: boolean },
): Promise<T> {
  // A host this client is not directly open on answers through a live relay when one reaches it and the
  // method may cross. findLiveRelay already refuses while a direct connection is open, which always wins.
  if (hostId && canProxyMethod(method)) {
    const relay = findLiveRelay(hostId);
    if (relay !== null && connections.has(relay.viaHostId)) {
      return meshCall<T>(relay.viaHostId, hostId, method, params, options);
    }
  }
  const target = resolveTarget(hostId);
  if (!target) {
    return Promise.reject(new Error(`cannot call ${method}: the host is not connected`));
  }
  // No options argument at all keeps the plain two-argument request, so existing calls are untouched.
  if (options === undefined) return target.connection.request<T>(method, params);
  return target.connection.request<T>(method, params, options);
}

/** Calls a method against the active session's owning host (or an explicit `hostId`). */
export function callForSession<T>(
  method: string,
  params: Record<string, unknown> = {},
  hostId?: string | null,
): Promise<T> {
  return call<T>(method, params, hostId ?? activeSessionHostId());
}

export interface BrowseResult {
  path: string;
  parent: string | null;
  entries: DirEntry[];
}

export interface FileText {
  text: string | null;
  binary: boolean;
  size: number;
}

export interface Branches {
  current: string | null;
  local: string[];
}

export interface ClientIdentity {
  clientKind: "desktop" | "browser" | "mobile";
  /** The same on every host this client pairs with (`clientId` in `hosts.ts`). */
  clientId: string;
  deviceName: string;
}

export type TriageAction =
  | "pin"
  | "unpin"
  | "close"
  | "reopen"
  | "snooze"
  | "unsnooze"
  | "read"
  | "unread";

export type QuestionAnswers = Record<string, string | string[] | boolean>;

export function registerTerminalHost(id: string, hostId?: string | null): void {
  const resolved = hostId ?? defaultHostId;
  if (resolved) {
    terminalHosts.set(id, { hostId: resolved });
    syncHot();
  }
}

/** A call about one session, on the host that owns it. */
function onThread<T>(method: string, id: string, params: Record<string, unknown> = {}): Promise<T> {
  return call<T>(method, { id, ...params }, hostForThread(id));
}

/** A call about skills: a project's on the host that has the project, else the ones of `hostId`. */
function forSkills<T>(method: string, params: { projectId?: string; [name: string]: unknown }, hostId?: string | null): Promise<T> {
  return call<T>(method, params, params.projectId ? hostForProject(params.projectId) : hostId);
}

/** Normalizes the second argument of the single-host update commands: a target host id or an options object. */
function updateParams(opts?: string | { hostId?: string; harness?: Harness; target?: UpdateTarget }): Record<string, unknown> {
  if (typeof opts === "string") return { hostId: opts };
  return {
    ...(opts?.hostId ? { hostId: opts.hostId } : {}),
    ...(opts?.harness ? { harness: opts.harness } : {}),
    ...(opts?.target ? { target: opts.target } : {}),
  };
}

/** Options a durable outbox passes through to the connection: its command id, and owned retries on a drop. */
export interface SendOptions {
  commandId?: string;
  durable?: boolean;
}

export interface SendMessageOptions extends SendOptions {
  /** The host to send to, when it is not the thread's recorded owner (an outbox replay names its row's host). */
  hostId?: string | null;
}

/** What `terminal.attach` answers, after the missed output has been sent as replay events. */
export interface TerminalAttachResult {
  id: string;
  seq: number;
  cols: number;
  rows: number;
  exited: boolean;
  code?: number | null;
  /** The host dropped the oldest kept output, so a replay starts mid-scrollback at `fromSeq`. */
  truncated: boolean;
  fromSeq: number;
}

export const api = {
  hello: async (
    identity: ClientIdentity,
    hostId?: string | null,
    conditional?: { ifBootId?: string | null; ifSeq?: number | null },
  ) => {
    const cond =
      conditional?.ifBootId && conditional.ifSeq !== undefined && conditional.ifSeq !== null
        ? { ifBootId: conditional.ifBootId, ifSeq: conditional.ifSeq }
        : {};
    const welcome = await call<Welcome>(
      "host.hello",
      { ...identity, ...cond, appends: true, lazyImages: true, protocolVersion: PROTOCOL_VERSION },
      hostId,
    );
    if (welcome.host.protocolVersion !== PROTOCOL_VERSION) throw new ProtocolMismatchError(welcome.host.protocolVersion);
    return welcome;
  },
  setVisibility: (visible: boolean, hostId?: string | null) =>
    call<null>("host.visibility", { visible }, hostId),

  getThread: (id: string, ifContent?: number | null) =>
    onThread<ThreadDetail>("threads.get", id, ifContent !== undefined && ifContent !== null ? { ifContent } : {}),
  /** Starts a closed session's agent ahead of the message being written to it. */
  warmThread: (id: string) => onThread<null>("threads.warm", id),
  unsubscribeThread: (id: string) => onThread<null>("threads.unsubscribe", id),
  createThread: (thread: CreateThread, hostId?: string | null, options?: SendOptions) =>
    call<ThreadSummary>(
      "threads.create",
      { ...thread, ...(options?.commandId !== undefined ? { commandId: options.commandId } : {}) },
      hostId ?? activeSessionHostId(),
      options?.durable !== undefined ? { durable: options.durable } : undefined,
    ),
  renameThread: (id: string, title: string) => onThread<null>("threads.rename", id, { title }),
  regenerateThreadTitle: (id: string) => onThread<string>("threads.regenerateTitle", id),
  deleteThread: (id: string) => onThread<null>("threads.delete", id),
  /** Deletes root sessions closed at least `olderThanDays` ago; with `dryRun`, only counts them. */
  deleteOldThreads: (olderThanDays = 30, dryRun = false, hostId?: string | null) =>
    callForSession<{ count: number; deleted: string[] }>("threads.deleteOld", { olderThanDays, dryRun }, hostId),
  setThreadProject: (id: string, projectId: string) => onThread<null>("threads.setProject", id, { projectId }),
  setThreadOption: (id: string, category: string, value: string) =>
    onThread<null>("threads.setOption", id, { category, value }),
  interruptThread: (id: string) => onThread<null>("threads.interrupt", id),
  setThreadPermission: (id: string, permission: Permission) =>
    onThread<null>("threads.setPermission", id, { permission }),
  setThreadProjectOnly: (id: string, on: boolean) => onThread<null>("threads.setProjectOnly", id, { on }),
  setThreadHarness: (id: string, harness: Harness, model?: string | null, effort?: string | null) =>
    onThread<null>("threads.setHarness", id, { harness, model, effort }),
  triageThread: (id: string, action: TriageAction, until?: number) =>
    onThread<null>("threads.triage", id, { action, until }),
  moveThread: (id: string, position: number) =>
    onThread<null>("threads.triage", id, { action: "move", position }),
  compactThread: (id: string) => onThread<null>("threads.compact", id),
  attachGithub: (
    id: string,
    item: { repo?: string | null; pull: boolean; number: number; title?: string | null; state?: "open" | "closed" | "merged" | null },
    hostId?: string | null,
  ) =>
    call<null>(
      "threads.attachGithub",
      {
        id,
        pull: item.pull,
        number: item.number,
        repo: item.repo || undefined,
        title: item.title || undefined,
        state: item.state || undefined,
      },
      hostId ?? hostForThread(id),
    ),
  detachGithub: (id: string, item: { repo?: string | null; pull: boolean; number: number }) =>
    call<null>(
      "threads.detachGithub",
      {
        id,
        pull: item.pull,
        number: item.number,
        repo: item.repo || undefined,
      },
      hostForThread(id),
    ),
  /** Whether a session at its usage limit carries on by itself when the window resets. */
  resumeAtReset: (id: string, on: boolean) => onThread<null>("threads.resumeAtReset", id, { on }),
  unlinkSession: (id: string, targetId: string) =>
    onThread<null>("threads.unlinkSession", id, { targetId }),
  rewindThread: (id: string, ordinal: number, files: boolean) =>
    onThread<null>("threads.rewind", id, { ordinal, files }),
  forkThread: (id: string, entryIndex: number) =>
    onThread<ThreadSummary>("threads.fork", id, { entryIndex }),
  continueFresh: (id: string) => onThread<ThreadSummary>("threads.continueFresh", id),

  /** The base64 of one picture in a tool's result, which conversations arrive without. */
  toolImage: (threadId: string, toolId: string, part: number) =>
    call<string>("threads.toolImage", { id: threadId, toolId, part }, hostForThread(threadId)),
  /** The files a sent message went out with. A host too old to know answers that it does not support this. */
  entryAttachments: (threadId: string, entryIndex: number) =>
    call<string[]>("threads.entryAttachments", { id: threadId, entryIndex }, hostForThread(threadId)).catch((error: unknown) => {
      if (error instanceof RpcError && error.code === "unsupported") return [];
      throw error;
    }),
  sendMessage: (message: SendMessage, options?: SendMessageOptions) =>
    call<{ queued: boolean; outcome?: "sent" | "queued" | "steered" | "restarted" }>(
      "message.send",
      { ...message, ...(options?.commandId !== undefined ? { commandId: options.commandId } : {}) },
      options?.hostId ?? hostForThread(message.threadId),
      options?.durable !== undefined ? { durable: options.durable } : undefined,
    ),
  sendQueued: (threadId: string, id: string) =>
    call<null>("queue.sendNow", { threadId, id }, hostForThread(threadId)),
  removeQueued: (threadId: string, id: string) =>
    call<null>("queue.remove", { threadId, id }, hostForThread(threadId)),
  respondApproval: (threadId: string, requestId: string, optionId: string | null) =>
    call<null>("approval.respond", { threadId, requestId, optionId }, hostForThread(threadId)),
  respondQuestion: (threadId: string, requestId: string, answers: QuestionAnswers | null) =>
    call<null>("question.respond", { threadId, requestId, answers }, hostForThread(threadId)),

  addProject: (path: string, hostId?: string | null) =>
    call<Project>("projects.add", { path }, hostId ?? activeSessionHostId()),
  removeProject: (id: string) => call<null>("projects.remove", { id }, hostForProject(id)),
  updateProject: (id: string, patch: { name?: string; trusted?: boolean }) =>
    call<null>("projects.update", { id, ...patch }, hostForProject(id)),

  browse: (path?: string, hostId?: string | null) =>
    call<BrowseResult>("fs.browse", { path }, hostId ?? activeSessionHostId()),
  searchSymbols: (root: string, query: string, limit = 20, hostId?: string | null) =>
    callForSession<CodeSymbol[]>("files.symbols", { root, query, limit }, hostId),
  listFiles: (root: string, path?: string, hostId?: string | null) =>
    callForSession<DirEntry[]>("files.list", { root, path }, hostId),
  readFile: (path: string, hostId?: string | null) => callForSession<FileText>("files.read", { path }, hostId),
  architecture: (root: string, hostId?: string | null) =>
    callForSession<Architecture>("files.architecture", { root }, hostId),
  mapArchitecture: (root: string, component: string | null, hostId?: string | null) =>
    callForSession<null>("architecture.derive", { root, component }, hostId),
  renameComponent: (root: string, component: string, name: string, hostId?: string | null) =>
    callForSession<null>("architecture.rename", { root, component, name }, hostId),
  moveToComponent: (root: string, path: string, component: string, hostId?: string | null) =>
    callForSession<null>("architecture.assign", { root, path, component }, hostId),
  exportArchitecture: (root: string, hostId?: string | null) =>
    callForSession<{ path: string }>("architecture.export", { root }, hostId),
  /**
   * `over` is what the save may replace: the text the edit started from, or `null` for a file that is gone. The host
   * refuses to save over anything else.
   */
  writeFile: (path: string, text: string, hostId?: string | null, over?: string | null) =>
    callForSession<null>(
      "files.write",
      { path, text, ...(over === null ? { absent: true } : { expected: over }) },
      hostId,
    ),
  createFile: (path: string, dir: boolean, hostId?: string | null) =>
    callForSession<null>("files.create", { path, dir }, hostId),
  renameFile: (from: string, to: string, hostId?: string | null) =>
    callForSession<null>("files.rename", { from, to }, hostId),
  copyFile: (from: string, into: string, hostId?: string | null) =>
    callForSession<string>("files.copy", { from, into }, hostId),
  deleteFile: (path: string, hostId?: string | null) => callForSession<null>("files.delete", { path }, hostId),
  searchFiles: (root: string, query: string, limit?: number, hostId?: string | null) =>
    callForSession<string[]>("files.search", { root, query, limit }, hostId),

  gitStatus: (cwd: string, hostId?: string | null) => callForSession<GitStatus>("git.status", { cwd }, hostId),
  gitDiff: (cwd: string, path?: string, staged?: boolean, hostId?: string | null, review = false) =>
    callForSession<FileDiff[]>(
      "git.diff",
      {
        cwd,
        path,
        review: review || undefined,
        staged,
      },
      hostId,
    ),
  /** Every file a rewind to this checkpoint would change, whoever changed it since. */
  checkpointFiles: (threadId: string, ordinal: number) =>
    call<string[]>("git.checkpointFiles", { threadId, ordinal }, hostForThread(threadId)),
  checkpointDiff: (threadId: string, ordinal: number) =>
    call<FileDiff[]>("git.checkpointDiff", { threadId, ordinal }, hostForThread(threadId)),
  /** `paths` limits the message, and the commit below, to those files; without it both cover everything that changed. */
  generateCommitMessage: (cwd: string, hostId?: string | null, paths?: string[]) =>
    callForSession<string>("git.generateMessage", { cwd, paths }, hostId),
  commit: (cwd: string, message: string, push: boolean, hostId?: string | null, paths?: string[], reviewed?: FileDiff[]) =>
    callForSession<string>("git.commit", { cwd, message, push, reviewed, paths }, hostId),
  /** Puts one file of a checkout from the state a diff showed to another; `null` is no file there. */
  putFile: (cwd: string, path: string, expected: string | null, text: string | null, hostId?: string | null) =>
    callForSession<null>("git.putFile", { cwd, path, expected, text }, hostId),
  createPr: (cwd: string, title: string, body: string, draft: boolean, threadId?: string, hostId?: string | null) =>
    callForSession<string>("git.createPr", { cwd, title, body, draft, threadId }, hostId),
  push: (cwd: string, hostId?: string | null) => callForSession<string>("git.push", { cwd }, hostId),
  pull: (cwd: string, hostId?: string | null) => callForSession<string>("git.pull", { cwd }, hostId),
  branches: (cwd: string, hostId?: string | null) => callForSession<Branches>("git.branches", { cwd }, hostId),
  switchBranch: (cwd: string, branch: string, create: boolean, hostId?: string | null) =>
    callForSession<string>("git.switch", { cwd, branch, create }, hostId),
  worktrees: (cwd: string, hostId?: string | null) => callForSession<WorktreeList>("worktrees.list", { cwd }, hostId),
  /**
   * Moves a session into another working tree: a folder the list gave, `main`, a new name, or "" for a new one with a
   * made-up name. Without `force` a session that would leave uncommitted files behind moves nowhere and says so.
   */
  switchWorktree: (threadId: string, worktree: string, base: WorktreeBase, force: boolean) =>
    call<WorktreeSwitch>("worktrees.switch", { threadId, worktree, base, force }, hostForThread(threadId)),
  inspectWorktree: (folder: string, mainCheckout: string | null, hostId?: string | null) =>
    callForSession<WorktreeLeftovers>("worktrees.inspect", { folder, mainCheckout }, hostId),
  removeWorktree: (folder: string, mainCheckout: string | null, discard: boolean, hostId?: string | null) =>
    callForSession<string>("worktrees.remove", { folder, mainCheckout, discard }, hostId),
  storedWorktrees: (hostId?: string | null) => callForSession<StoredWorktree[]>("worktrees.stored", {}, hostId),
  deleteUnlistedWorktree: (folder: string, hostId?: string | null) =>
    callForSession<string>("worktrees.deleteUnlisted", { folder }, hostId),

  /**
   * Opens a shell on the host that owns the folder. `clientTerminalId` makes the open idempotent: a retried open
   * (after a drop, say) takes over the terminal it already spawned instead of starting a second one. Hosts before
   * `terminal-reattach-v1` answer just `{ id }`. A host reached only through a live relay opens there, and the
   * terminal stays on that relay for its whole life.
   */
  openTerminal: async (
    cwd: string,
    cols: number,
    rows: number,
    hostId?: string | null,
    clientTerminalId?: string,
  ) => {
    const resolved = hostId ?? activeSessionHostId();
    const route = resolved !== null ? routeFor(resolved) : null;
    // Terminal output comes back over the relay's live subscription, so make sure one exists before opening.
    if (route?.viaHostId !== undefined) {
      await ensureLiveSubscription(route.viaHostId, route.hostId).catch(() => undefined);
    }
    const params = { cwd, cols, rows, ...(clientTerminalId !== undefined ? { clientTerminalId } : {}) };
    const res = await (route !== null
      ? callRoute<{ id: string; seq?: number; cols?: number; rows?: number }>(route, "terminal.open", params)
      : call<{ id: string; seq?: number; cols?: number; rows?: number }>("terminal.open", params, resolved));
    if (route !== null) {
      terminalHosts.set(
        res.id,
        route.viaHostId !== undefined
          ? { ...route, liveId: liveSubscription(route.viaHostId, route.hostId)?.liveId }
          : route,
      );
      syncHot();
    }
    return res;
  },
  /** Reattaches to a terminal that outlived its socket, replaying the output past `afterSeq`. */
  attachTerminal: async (id: string, afterSeq?: number) => {
    const active = activeSessionHostId();
    const route = terminalHosts.get(id) ?? (active !== null ? routeFor(active) : null);
    const params = { id, ...(afterSeq !== undefined ? { afterSeq } : {}) };
    const res = await (route !== null
      ? callRoute<TerminalAttachResult>(route, "terminal.attach", params)
      : call<TerminalAttachResult>("terminal.attach", params, null));
    // Re-latch the routing: the terminal is alive on this host whatever socket it is attached to, and a
    // proxied one stays on its relay even when a direct socket has since opened.
    if (route !== null) {
      terminalHosts.set(
        id,
        route.viaHostId !== undefined
          ? { ...route, liveId: liveSubscription(route.viaHostId, route.hostId)?.liveId }
          : route,
      );
      syncHot();
    }
    return res;
  },
  /** Lets a terminal run on without its socket, keeping its PTY and scrollback for a later attach. */
  detachTerminal: (id: string) => {
    const route = terminalHosts.get(id);
    return route !== undefined
      ? callRoute<null>(route, "terminal.detach", { id })
      : call<null>("terminal.detach", { id }, activeSessionHostId());
  },
  /** Every terminal the host runs for this client, attached or detached. */
  listTerminals: (hostId?: string | null) =>
    call<TerminalInfo[]>("terminal.list", {}, hostId ?? activeSessionHostId()),
  terminalInput: (id: string, data: string) => {
    const route = terminalHosts.get(id);
    return route !== undefined
      ? callRoute<null>(route, "terminal.input", { id, data })
      : call<null>("terminal.input", { id, data }, activeSessionHostId());
  },
  resizeTerminal: (id: string, cols: number, rows: number) => {
    const route = terminalHosts.get(id);
    return route !== undefined
      ? callRoute<null>(route, "terminal.resize", { id, cols, rows })
      : call<null>("terminal.resize", { id, cols, rows }, activeSessionHostId());
  },
  forgetTerminal: (id: string) => {
    terminalHosts.delete(id);
    syncHot();
  },
  closeTerminal: (id: string) => {
    const route = terminalHosts.get(id);
    terminalHosts.delete(id);
    syncHot();
    return route !== undefined
      ? callRoute<null>(route, "terminal.close", { id })
      : call<null>("terminal.close", { id }, activeSessionHostId());
  },

  usageWindows: (force = false, hostId?: string | null) =>
    call<UsageWindow[]>("usage.windows", { force }, hostId),

  setSettings: (path: string, value: JsonValue, hostId?: string | null) =>
    call<null>("settings.set", { path, value }, hostId),
  setSettingsBatch: (updates: Array<{ path: string; value: JsonValue }>, hostId?: string | null) =>
    call<null>("settings.set", { updates }, hostId),

  devices: (hostId?: string | null) => call<Device[]>("devices.list", {}, hostId),
  /** `access` is what a computer that uses the code gets; a phone or browser needs a `full` one. */
  pairDevice: (hostId?: string | null, access: NetworkAccess = "full") => call<Pairing>("devices.pair", { access }, hostId),
  revokeDevice: (id: string, hostId?: string | null) => call<null>("devices.revoke", { id }, hostId),

  peers: (hostId?: string | null) => call<PeerSummary[]>("peers.list", {}, hostId),
  /** `access` is what the computer at `address` gets in the network of `hostId`. */
  linkPeer: (address: string, code: string, access: NetworkAccess, hostId?: string | null) =>
    call<PeerSummary>("peers.link", { address, code, access }, hostId),
  setPeerAccess: (peerHostId: string, access: NetworkAccess, hostId?: string | null) =>
    call<null>("peers.setAccess", { hostId: peerHostId, access }, hostId),
  /** Removes a computer from the whole network. */
  unlinkPeer: (peerHostId: string, hostId?: string | null) =>
    call<null>("peers.unlink", { hostId: peerHostId }, hostId),
  syncPeers: (hostId?: string | null) => call<PeerSummary[]>("peers.sync", {}, hostId),
  invitePeer: (peerHostId: string, hostId?: string | null) =>
    call<PeerInvite>("peers.invite", { hostId: peerHostId }, hostId),

  replicasList: (known: Record<string, Record<string, [number, number]>>, hostId: string) =>
    call<{ heads: Record<string, Record<string, [number, number]>>; rows: Replica[]; changes: CloseChange[] }>(
      "replicas.list",
      { known },
      hostId,
    ),
  replicasSnapshot: (id: string, version: number, hostId: string) =>
    call<ConversationCheckpoint>("replicas.snapshot", { id, version }, hostId),
  replicasBlock: (hash: string, hostId: string) => call<string>("replicas.block", { hash }, hostId),
  replicasMissing: (blocks: string[], hostId: string) => call<string[]>("replicas.missing", { blocks }, hostId),
  replicasUpload: (hash: string, data: string, hostId: string) =>
    call<null>("replicas.upload", { hash, data }, hostId),
  replicasApply: (rows: Replica[], changes: CloseChange[], hostId: string) =>
    call<{ stale: string[]; unlinked: string[]; moved?: string[] }>("replicas.apply", { rows, changes }, hostId),
  replicasContinue: (
    params: { hostId: string; id: string; version: number; projectId: string | null; confirmed?: boolean },
    hostId: string,
  ) => call<{ thread: ThreadSummary } | { warning: string }>("replicas.continue", params, hostId),

  editors: (hostId?: string | null) => callForSession<EditorChoice[]>("platform.editors", {}, hostId),
  platformChecks: (hostId?: string | null) => call<SystemChecks>("platform.checks", {}, hostId),
  enableTailscaleHttps: (hostId?: string | null) =>
    call<TailscaleCheck>("platform.enableTailscaleHttps", {}, hostId),
  revealFolder: (path: string, hostId?: string | null) =>
    callForSession<null>("platform.reveal", { path }, hostId),
  openEditor: (path: string, editor?: string, hostId?: string | null) =>
    callForSession<null>("platform.openEditor", { path, editor }, hostId),

  /** App update state as the host's desktop shell last reported it. */
  updateStatus: (hostId?: string | null) => call<UpdateState>("update.status", {}, hostId),
  /** Asks a host to check for updates; the second argument is a target host id or an options object. */
  checkUpdate: (hostId?: string | null, opts?: string | { hostId?: string; harness?: Harness; target?: UpdateTarget }) =>
    call<UpdateState>("update.check", updateParams(opts), hostId),
  /** Asks a host to download and install ready updates; the second argument is a target host id or an options object. */
  installUpdate: (hostId?: string | null, opts?: string | { hostId?: string; harness?: Harness; target?: UpdateTarget }) =>
    call<UpdateState>("update.install", updateParams(opts), hostId),
  /** Cancels a deferred install waiting for idle; the second argument is a target host id or an options object. */
  cancelUpdate: (hostId?: string | null, opts?: string | { hostId?: string; harness?: Harness; target?: UpdateTarget }) =>
    call<UpdateState>("update.cancel", updateParams(opts), hostId),
  /** Checks every host this one knows, linked peers included; results keyed by host id. */
  checkAllUpdates: (hostId?: string | null, target?: UpdateTarget) =>
    call<Record<string, UpdateActionResult>>("update.checkAll", target ? { target } : {}, hostId),
  /** Installs ready updates on every host this one knows, linked peers first and the local host last. */
  installAllUpdates: (hostId?: string | null, target?: UpdateTarget) =>
    call<Record<string, UpdateActionResult>>("update.installAll", target ? { target } : {}, hostId),

  skills: (projectId?: string, hostId?: string | null) =>
    forSkills<SkillInfo[]>("skills.list", { projectId }, hostId),
  repoSkills: (projectId: string) => call<RepoSkillInfo[]>("skills.repo", { projectId }, hostForProject(projectId)),
  skillsCatalog: (query?: string, hostId?: string | null) =>
    call<SkillCatalogEntry[]>("skills.catalog", { query }, hostId),
  toggleSkill: (name: string, enabled: boolean, projectId?: string, hostId?: string | null) =>
    forSkills<null>("skills.toggle", { name, enabled, projectId }, hostId),
  installSkill: (entry: SkillCatalogEntry, projectId?: string, hostId?: string | null) =>
    forSkills<SkillInfo>("skills.install", { entry, projectId }, hostId),
  installSkillRepo: (source: string, projectId?: string, hostId?: string | null) =>
    forSkills<SkillInfo[]>("skills.installRepo", { source, projectId }, hostId),
  updateSkills: (names: string[], hostId?: string | null) =>
    call<SkillsUpdateResult>("skills.update", { names }, hostId),
  uninstallSkill: (name: string, hostId?: string | null) =>
    call<null>("skills.uninstall", { name }, hostId),

  /** `POST /attachments`: the bytes go over HTTP, not JSON-RPC. Auth is the same cookie or token. */
  uploadAttachment,
  /** An attachment of one of `threadId`'s messages, fetched from the host that owns the session. */
  downloadAttachment: (threadId: string, id: string) => downloadAttachment(id, hostForThread(threadId)),
  /** A local image file referenced in a Markdown message, fetched from the active session's host. */
  downloadImageFile: (path: string, hostId?: string | null) =>
    downloadImageFile(path, hostId ?? activeSessionHostId()),
};
