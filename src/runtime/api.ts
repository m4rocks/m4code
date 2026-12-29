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

import { PROTOCOL_VERSION, ProtocolMismatchError, RpcError, type Connection } from "./rpc";
import { useAppStore } from "./store";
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

const hotData = import.meta.hot?.data as
  | {
      connections?: Map<string, ConnectionEntry>;
      defaultHostId?: string | null;
      terminalHosts?: Map<string, string>;
    }
  | undefined;

const connections: Map<string, ConnectionEntry> = hotData?.connections ?? new Map();
/**
 * The host each terminal id lives on, latched when it opens and kept across disconnects: a detachable PTY
 * survives its socket, so only an explicit close or exit (not a dropped connection) forgets the routing.
 */
const terminalHosts: Map<string, string> = hotData?.terminalHosts ?? new Map();
let defaultHostId: string | null = hotData?.defaultHostId ?? null;

function syncHot(): void {
  if (!import.meta.hot) return;
  import.meta.hot.data.connections = connections;
  import.meta.hot.data.defaultHostId = defaultHostId;
  import.meta.hot.data.terminalHosts = terminalHosts;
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
  for (const [termId, owner] of terminalHosts.entries()) {
    if (owner === oldId) terminalHosts.set(termId, newId);
  }
  syncHot();
}

export function unregisterConnection(hostId: string): void {
  connections.delete(hostId);
  if (defaultHostId === hostId) {
    defaultHostId = connections.keys().next().value ?? null;
  }
  for (const [termId, owner] of terminalHosts.entries()) {
    if (owner === hostId) terminalHosts.delete(termId);
  }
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

/** One JSON-RPC call; a feature area adds its own methods in its own module rather than here. */
export function call<T>(
  method: string,
  params: Record<string, unknown> = {},
  hostId?: string | null,
  options?: { durable?: boolean },
): Promise<T> {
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
    terminalHosts.set(id, resolved);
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
  setThreadProject: (id: string, projectId: string) => onThread<null>("threads.setProject", id, { projectId }),
  setThreadOption: (id: string, category: string, value: string) =>
    onThread<null>("threads.setOption", id, { category, value }),
  interruptThread: (id: string) => onThread<null>("threads.interrupt", id),
  setThreadPermission: (id: string, permission: Permission) =>
    onThread<null>("threads.setPermission", id, { permission }),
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
   * `terminal-reattach-v1` answer just `{ id }`.
   */
  openTerminal: async (
    cwd: string,
    cols: number,
    rows: number,
    hostId?: string | null,
    clientTerminalId?: string,
  ) => {
    const resolved = hostId ?? activeSessionHostId();
    const res = await call<{ id: string; seq?: number; cols?: number; rows?: number }>(
      "terminal.open",
      { cwd, cols, rows, ...(clientTerminalId !== undefined ? { clientTerminalId } : {}) },
      resolved,
    );
    if (resolved) terminalHosts.set(res.id, resolved);
    return res;
  },
  /** Reattaches to a terminal that outlived its socket, replaying the output past `afterSeq`. */
  attachTerminal: async (id: string, afterSeq?: number) => {
    const owner = terminalHosts.get(id) ?? activeSessionHostId();
    const res = await call<TerminalAttachResult>(
      "terminal.attach",
      { id, ...(afterSeq !== undefined ? { afterSeq } : {}) },
      owner,
    );
    // Re-latch the routing: the terminal is alive on this host whatever socket it is attached to.
    if (owner) terminalHosts.set(id, owner);
    return res;
  },
  /** Lets a terminal run on without its socket, keeping its PTY and scrollback for a later attach. */
  detachTerminal: (id: string) =>
    call<null>("terminal.detach", { id }, terminalHosts.get(id) ?? activeSessionHostId()),
  /** Every terminal the host runs for this client, attached or detached. */
  listTerminals: (hostId?: string | null) =>
    call<TerminalInfo[]>("terminal.list", {}, hostId ?? activeSessionHostId()),
  terminalInput: (id: string, data: string) =>
    call<null>("terminal.input", { id, data }, terminalHosts.get(id) ?? activeSessionHostId()),
  resizeTerminal: (id: string, cols: number, rows: number) =>
    call<null>("terminal.resize", { id, cols, rows }, terminalHosts.get(id) ?? activeSessionHostId()),
  forgetTerminal: (id: string) => terminalHosts.delete(id),
  closeTerminal: (id: string) => {
    const owner = terminalHosts.get(id) ?? activeSessionHostId();
    terminalHosts.delete(id);
    return call<null>("terminal.close", { id }, owner);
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
