import { create } from "zustand";

import { plural } from "@/chat/markdown/markdown.logic";
import { localDrafts, moveDraft } from "@/composer/composer.logic";
import type { CloseChange } from "@/protocol/CloseChange";
import type { ConversationCheckpoint } from "@/protocol/ConversationCheckpoint";
import type { Replica } from "@/protocol/Replica";

import { api } from "./api";
import { evictCachedThread, primeCheckpointDetail, showCheckpoint } from "./details";
import { useHosts } from "./hosts";
import { lazyToast } from "./lazyToast";
import { peerListIgnoredIn } from "./networkState";
import {
  clearEvictions,
  deleteEviction,
  mergeReplica,
  pruneCheckpoints,
  readEvictions,
  readReplicas,
  writeEviction,
  writeReplicas,
  type PersistedEviction,
} from "./replicaDb";
import { tryRestoreSelection, useSelection } from "./selection";
import {
  acceptChange,
  acknowledge,
  closeChanges,
  replicaFor,
  replicaKey,
  replicas,
  superseded,
  upgradePendingCloses,
} from "./sessionCache";
import { whileChanging } from "./sessionChanges";
import { refreshReplicas, STALE_BUSY, useAppStore, type AppState, type EnvironmentState } from "./store";
import { setClosed } from "./writes";

type Heads = Record<string, Record<string, [number, number]>>;
const key = (row: Replica) => replicaKey(row.hostId, row.id);
const active = (row: Replica) => row.summary !== null && STALE_BUSY.has(row.summary.status);
export const SESSION_REPLICATION_CAPABILITY = "session-replication-v2";
const supported = (env: EnvironmentState) => env.status === "open" && env.welcome?.host.capabilities.includes(SESSION_REPLICATION_CAPABILITY);
/**
 * Whom owner O lets carry its sessions. A host known to be controlled carries nobody's, even if O has not heard yet, and
 * neither does one side of a dispute until the user has settled it.
 */
const vouchedBy = (owner: string) => {
  const { environments } = useAppStore.getState();
  if (peerListIgnoredIn(environments, owner)) return [];
  return (useHosts.getState().vouched[owner] ?? []).filter((host) => !peerListIgnoredIn(environments, host));
};
/** Owner O's own last peer list is the only evidence that O's sessions may pass through host H. */
const linked = (env: EnvironmentState, owner: string) => env.id === owner || vouchedBy(owner).includes(env.id);
const dismissed = (owner: string) => useHosts.getState().dismissedPeerIds.includes(owner);
/** The desktops whose sessions `env` may carry news of: itself and every owner that vouched for it. */
const ownersThrough = (env: EnvironmentState) =>
  dismissed(env.id)
    ? []
    : [
        env.id,
        ...Object.keys(useHosts.getState().vouched).filter((owner) => owner !== env.id && vouchedBy(owner).includes(env.id)),
      ].filter((owner) => !dismissed(owner));

/** Checkpoints advertised by each connected host (`viaHostId -> Map<replicaKey(owner, threadId), cpVersion>`). */
const remoteCheckpoints = new Map<string, Map<string, number>>();

export function hasDestinationCheckpoint(hostId: string, threadId: string): boolean {
  const owner = useAppStore.getState().threadHosts[threadId];
  return Boolean(owner && (remoteCheckpoints.get(hostId)?.get(replicaKey(owner, threadId)) ?? 0) > 0);
}

export function clearRemoteCheckpoints(hostId: string): void {
  if (remoteCheckpoints.delete(hostId)) refreshReplicas();
}

export function useCheckpoint(id: string | null): number | null {
  return useAppStore((s) => id ? (replicaFor(s.threadHosts[id] ?? "", id)?.checkpoint?.savedAt ?? null) : null);
}

const budgetKey = "m4code.replicaBudget";
export function cacheBudget(): number {
  return Math.max(8, Math.min(512, Number(localStorage.getItem(budgetKey)) || 64));
}

export function setCacheBudget(mb: number): void {
  localStorage.setItem(budgetKey, String(mb));
  evicted.clear();
  failedCapture.clear();
  persistClearEvictions("evicted");
  persistClearEvictions("failedCapture");
  void trimCache().catch(storageFailure);
}

// A pruned revision stays out until the user opens it, increases the budget, or the source advances.
const evicted = new Map<string, number>();
// A revision whose capture hits the storage limit is skipped on background polls until contentVersion advances.
const failedCapture = new Map<string, number>();

// Persist eviction state so a cold start does not re-download what was already skipped. IDB failures are ignored:
// the in-memory maps still prevent re-downloads for this session.
function persistEviction(key: string, hostId: string, contentVersion: number, kind: PersistedEviction["kind"]): void {
  void writeEviction({ key, hostId, contentVersion, kind, at: Date.now() }).catch(() => {});
}
function persistDeleteEviction(key: string): void {
  void deleteEviction(key).catch(() => {});
}
function persistClearEvictions(kind: PersistedEviction["kind"]): void {
  void clearEvictions(kind).catch(() => {});
}

function storageFailure() {
  lazyToast.error("Could not save offline conversations. Check this device’s storage.", { id: "session-quota" });
}

async function trimCache(): Promise<void> {
  let remaining = cacheBudget() * 1024 * 1024;
  const dropped: Replica[] = [];
  for (const row of recent()) {
    if (!row.checkpoint?.chunks) continue;
    const bytes = row.checkpoint.chunks.reduce((sum, chunk) => sum + chunk.length * 2, 0);
    if (bytes <= remaining) {
      remaining -= bytes;
    } else {
      evicted.set(key(row), row.contentVersion);
      persistEviction(key(row), row.hostId, row.contentVersion, "evicted");
      replicas.set(key(row), { ...row, checkpoint: undefined });
      dropped.push(row);
    }
  }
  if (dropped.length) {
    refreshReplicas();
    await pruneCheckpoints(dropped);
  }
}

function recent() {
  return Array.from(replicas.values()).sort((a, b) => (b.summary?.lastActivity ?? 0) - (a.summary?.lastActivity ?? 0));
}

function headsFor(env: EnvironmentState, requested?: string): Heads {
  const heads: Heads = Object.create(null);
  const remote = remoteCheckpoints.get(env.id);
  for (const row of replicas.values()) {
    if (!linked(env, row.hostId)) continue;
    const rowKey = key(row);
    // Avoid re-downloading manifests on every poll for checkpoints intentionally evicted or skipped by storage limits.
    const skipped = !requested && !row.checkpoint &&
      (evicted.get(rowKey) === row.contentVersion || failedCapture.get(rowKey) === row.contentVersion);
    const cpVersion = row.checkpoint?.version ?? (skipped ? (remote?.get(rowKey) ?? 0) : 0);
    (heads[row.hostId] ??= Object.create(null))[row.id] = [row.version, cpVersion];
  }
  return heads;
}

function install(rows: Replica[], deferRefresh = false): boolean {
  let changed = false;
  for (const row of rows) {
    if (dismissed(row.hostId)) continue;
    const rowKey = key(row);
    const prev = replicas.get(rowKey);
    const merged = mergeReplica(prev, row);
    if (merged) {
      if (merged !== prev) changed = true;
      replicas.set(rowKey, merged);
      if (upgradePendingCloses(merged)) changed = true;
    }
  }
  // A caller downloading several rows defers the full merged-list rebuild until its loop is done, and says so
  // back through the return value so it can refresh exactly once.
  if (changed && !deferRefresh) refreshReplicas();
  for (const row of rows) {
    if (useSelection.getState().threadId === row.id && row.checkpoint && replicaFor(row.hostId, row.id)?.summary !== null) {
      useAppStore.getState().openThread(row.id);
      showCheckpoint(row.id);
    }
  }
  tryRestoreSelection();
  return changed;
}

async function persist(rows: Replica[], deferRefresh = false): Promise<boolean> {
  if (!rows.length) return false;
  await writeReplicas(rows);
  return install(rows, deferRefresh);
}

async function download(via: string, row: Replica, cp: ConversationCheckpoint): Promise<Replica> {
  if (via !== row.hostId && !vouchedBy(row.hostId).includes(via)) {
    throw new Error("That computer is not linked by the session’s owner.");
  }
  const previous = replicaFor(row.hostId, row.id)?.checkpoint;
  // Held blocks by their hash, built once, instead of a linear scan of every block for each one wanted.
  const cachedByHash = new Map<string, string>();
  if (previous?.chunks !== undefined) {
    for (const [index, hash] of previous.blocks.entries()) {
      const chunk = previous.chunks[index];
      if (chunk !== undefined) cachedByHash.set(hash, chunk);
    }
  }
  const chunks: string[] = [];
  for (const hash of cp.blocks) {
    const cached = cachedByHash.get(hash);
    if (cached !== undefined) { chunks.push(cached); continue; }
    const data = await api.replicasBlock(hash, via);
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(data));
    if (Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("") !== hash) {
      throw new Error("The conversation transfer was interrupted.");
    }
    chunks.push(data);
  }
  const parsed: unknown = JSON.parse(chunks.join(""));
  if (!Array.isArray(parsed)) throw new Error("Invalid conversation.");
  const checkpoint: ConversationCheckpoint = { ...cp, chunks };
  // The parse that just validated the transfer is the conversation's rows: hand them to the checkpoint cache
  // instead of discarding them and parsing the same text again when the conversation is shown — but only for
  // the conversation on screen. Priming every background download would retain each parsed conversation.
  if (useSelection.getState().threadId === row.id) {
    primeCheckpointDetail(checkpoint, parsed as Parameters<typeof primeCheckpointDetail>[1]);
  }
  return { ...row, checkpoint };
}

/** A snooze that ran out says the same as none: the owner drops it on its own. */
const pendingSnooze = (until: number | null | undefined) => (until != null && until > Date.now() ? until : null);

// Upload only missing blocks. None of them can be opened as a session until apply commits.
async function send(host: string, rows: Replica[], changes: CloseChange[], options: { allowForeign?: boolean } = {}) {
  const maySend = (owner: string) => options.allowForeign === true || host === owner || vouchedBy(owner).includes(host);
  const outgoingRows = rows.filter((row) => maySend(row.hostId));
  const outgoingChanges = changes.filter((change) => maySend(change.hostId));
  if (outgoingRows.length === 0 && outgoingChanges.length === 0) return [];
  const manifests: Replica[] = [];
  for (const row of outgoingRows) {
    const cp = row.checkpoint;
    if (!cp?.chunks) { manifests.push(row); continue; }
    const chunkByHash = new Map<string, string>();
    for (const [index, hash] of cp.blocks.entries()) {
      const chunk = cp.chunks[index];
      if (chunk !== undefined) chunkByHash.set(hash, chunk);
    }
    const missing = await api.replicasMissing(cp.blocks, host);
    for (const hash of missing) {
      await api.replicasUpload(hash, chunkByHash.get(hash)!, host);
    }
    manifests.push({ ...row, checkpoint: { ...cp, chunks: undefined } });
  }
  // A desktop from before snoozes travelled would read one as a reopen: it waits for that desktop's update.
  const snoozes = useAppStore.getState().environments[host]?.welcome?.host.capabilities.includes("offline-snooze");
  const readable = snoozes ? outgoingChanges : outgoingChanges.filter((edit) => edit.snoozedUntil == null);
  const { stale, unlinked } = await api.replicasApply(manifests, readable, host);
  for (const edit of readable) {
    // Keep an accepted edit until the matching decision arrives. A quick undo still needs its order.
    if (edit.hostId === host && stale.includes(edit.op)) {
      acknowledge(edit);
      lazyToast.info("Skipped an offline close or snooze because the session changed.");
    }
  }
  return unlinked;
}

/**
 * Hands the close choices kept here to every desktop in reach at once. The full exchange carries them too, but only
 * after what else it moves, and it waits for one already running, which left a session open elsewhere for seconds.
 */
function pushCloses(): void {
  for (const env of Object.values(useAppStore.getState().environments)) {
    if (!supported(env)) continue;
    const edits = ownersThrough(env).flatMap(closeChanges).filter((edit) => !superseded(edit));
    // What does not arrive now goes with the next exchange.
    if (edits.length > 0) void send(env.id, [], edits).catch(() => undefined);
  }
}

/** A close or reopen of a session whose desktop is away, made on another client of a desktop this one is connected to. */
export function receiveClose(edit: CloseChange, fromHostId?: string): void {
  if (fromHostId !== undefined && fromHostId !== edit.hostId && !vouchedBy(edit.hostId).includes(fromHostId)) return;
  if (!dismissed(edit.hostId) && acceptChange(edit)) refreshReplicas();
}

async function sync(id: string, requested?: string) {
  const initial = useAppStore.getState().environments[id];
  if (!initial || !supported(initial)) return;
  const allowed = (owner: string) => {
    const current = useAppStore.getState().environments[id];
    return Boolean(current && supported(current) && !dismissed(id) && !dismissed(owner) && linked(current, owner));
  };
  const known = headsFor(initial, requested);
  const inventory = await api.replicasList(known, id);
  const advertised = new Map<string, number>();
  for (const [owner, rows] of Object.entries(inventory.heads)) {
    if (!allowed(owner)) continue;
    for (const [threadId, [, cpVersion]] of Object.entries(rows)) {
      if (cpVersion > 0) advertised.set(replicaKey(owner, threadId), cpVersion);
    }
  }
  const prevAdvertised = remoteCheckpoints.get(id);
  const advertisedChanged = !prevAdvertised || prevAdvertised.size !== advertised.size ||
    Array.from(advertised.entries()).some(([entry, ver]) => prevAdvertised.get(entry) !== ver);
  if (advertisedChanged) remoteCheckpoints.set(id, advertised);
  const incoming = inventory.rows.filter((row) => allowed(row.hostId));
  if (!allowed(id)) return;
  // The persist below refreshes the merged lists itself when its rows changed them; refresh here only when
  // they did not, so one sync never rebuilds the lists twice for the same news.
  const changedRows = await persist(incoming.map((row) => ({ ...row, checkpoint: undefined })));
  if (!changedRows && advertisedChanged) refreshReplicas();
  const current = useAppStore.getState().environments[id];
  if (!current || !allowed(id)) return;
  const owners = ownersThrough(current);
  let changed = false;
  for (const edit of inventory.changes) {
    if (allowed(edit.hostId) && edit.guard >= (replicaFor(edit.hostId, edit.id)?.guard ?? 0)) {
      changed = acceptChange(edit) || changed;
    }
  }
  const edits = owners.flatMap(closeChanges).filter((edit) => {
    if (superseded(edit)) {
      acknowledge(edit);
      changed = true;
      const replica = replicaFor(edit.hostId, edit.id);
      const alreadyApplied = replica?.summary !== null && replica?.summary !== undefined &&
        (replica.summary.closedAt !== null) === (edit.closedAt !== null) &&
        pendingSnooze(replica.summary.snoozedUntil) === pendingSnooze(edit.snoozedUntil);
      if (!alreadyApplied && edit.guard < (replica?.guard ?? 0)) {
        lazyToast.info("Skipped an offline close or snooze because the session changed.");
      }
      return false;
    }
    return !inventory.changes.some((seen) => seen.op === edit.op);
  });
  if (changed) refreshReplicas();
  const outgoing = recent().filter((row) => {
    if (!allowed(row.hostId) || row.hostId === id) return false;
    const [version, cp] = inventory.heads[row.hostId]?.[row.id] ?? [0, 0];
    return row.version > version || (row.checkpoint?.version ?? 0) > cp;
  });
  // Make metadata and pending decisions durable even if a large transcript never finishes.
  if (edits.length || outgoing.length) {
    const summaries = outgoing.filter((row) => row.version > (inventory.heads[row.hostId]?.[row.id]?.[0] ?? 0));
    if (edits.length || summaries.length) {
      // Keep requests below the socket frame limit for large session lists.
      for (let start = 0; start < Math.max(1, summaries.length); start += 100) {
        const batch = summaries.slice(start, start + 100).map((row) => ({ ...row, checkpoint: undefined }));
        await send(id, batch, start === 0 ? edits : []);
      }
      refreshReplicas();
    }
  }
  for (const row of outgoing) {
    if (!allowed(row.hostId) || !row.checkpoint || (inventory.heads[row.hostId]?.[row.id]?.[1] ?? 0) >= row.checkpoint.version) continue;
    try {
      await send(id, [row], []);
    } catch (error) {
      if (!allowed(id)) throw error;
      console.warn("Could not relay a conversation", error);
    }
  }
  const candidates = recent().filter((row) => row.summary && allowed(row.hostId));
  const selected = requested ?? useSelection.getState().threadId;
  const targets = requested ? candidates.filter((row) => row.id === requested) : candidates.slice(0, 100);
  const priority = candidates.find((row) => row.id === selected);
  if (priority) targets.unshift(priority);
  let count = 0;
  // Installed as they land, but the merged-list rebuild is deferred until the loop is done: up to eight
  // downloads used to cost eight full rebuilds of every session list.
  let downloadedChanged = false;
  try {
    for (const row of new Set(targets)) {
      if (!allowed(row.hostId) || useAppStore.getState().environments[id]?.status !== "open") break;
      if (!requested && (evicted.get(key(row)) === row.contentVersion || failedCapture.get(key(row)) === row.contentVersion)) continue;
      const current = row.checkpoint?.version ?? 0;
      const owner = id === row.hostId;
      const available = inventory.heads[row.hostId]?.[row.id]?.[1] ?? 0;
      if (current >= row.contentVersion && !requested) continue;
      const capture = owner && !active(row) && (available < row.contentVersion || requested);
      if (!capture && available <= current) continue;
      try {
        const cp = capture
          ? await api.replicasSnapshot(row.id, row.contentVersion, id)
          : incoming.find((r) => r.hostId === row.hostId && r.id === row.id)?.checkpoint;
        if (!cp || !allowed(row.hostId) || cp.version < row.floor) continue;
        const full = await download(id, row, cp);
        if (allowed(row.hostId)) downloadedChanged = (await persist([full], true)) || downloadedChanged;
      } catch (error) {
        if (requested || error instanceof DOMException) throw error;
        if (capture && error instanceof Error && error.message.toLowerCase().includes("limit")) {
          failedCapture.set(key(row), row.contentVersion);
          persistEviction(key(row), row.hostId, row.contentVersion, "failedCapture");
        }
        // A turn may have started between list and snapshot. Other sessions are still available.
        continue;
      }
      if (++count >= 8) break;
    }
  } finally {
    if (downloadedChanged) {
      refreshReplicas();
      tryRestoreSelection();
    }
  }
  if (count && !requested) await trimCache();
}

const inFlight = new Map<string, Promise<void>>();
async function exchange(env: EnvironmentState, requested?: string) {
  while (inFlight.has(env.id)) {
    await inFlight.get(env.id)!.catch(() => undefined);
    if (!requested) return;
  }
  const current = useAppStore.getState().environments[env.id];
  if (!current || !supported(current)) return;
  const task = sync(current.id, requested);
  inFlight.set(env.id, task);
  try { await task; } finally { if (inFlight.get(env.id) === task) inFlight.delete(env.id); }
}

const FAST_RELAY_MS = 50;
const NORMAL_RELAY_MS = 350;
/** The least a non-fast nudge may follow the last exchange by: thread churn alone never syncs more often than this. */
const NONFAST_THROTTLE_MS = 5_000;
let relayNudge: ((fast?: boolean) => void) | null = null;

/** Schedules a replica exchange (50 ms coalesce when `fast`; otherwise at most one exchange per throttle window) on host push or app wake. */
export function nudgeRelay(fast = false): void {
  relayNudge?.(fast);
}

export function startRelay(): () => void {
  let stopped = false;
  let ready = false;
  let timer: number | undefined;
  let timerFast = false;
  let lastRunAt: number | null = null;
  /** The exchange each skipped environment was waiting on, and whether the skipped nudge was fast. */
  const retryAfter = new Map<string, { task: Promise<void>; fast: boolean }>();

  const followUpWhenFinished = (envId: string, task: Promise<void>, fast: boolean) => {
    const pending = retryAfter.get(envId);
    if (pending?.task === task) {
      pending.fast = pending.fast || fast;
      return;
    }
    const entry = { task, fast };
    retryAfter.set(envId, entry);
    void task.catch(() => undefined).finally(() => {
      if (retryAfter.get(envId) !== entry) return;
      retryAfter.delete(envId);
      if (stopped) return;
      // A slow follow-up is throttled from when the exchange settled, not from when it started:
      // an exchange that itself ran past the throttle window must not loop straight back into another.
      if (!entry.fast) lastRunAt = Date.now();
      schedule(entry.fast);
    });
  };

  const run = () => {
    const wasFast = timerFast;
    if (timer !== undefined) window.clearTimeout(timer);
    timer = undefined;
    timerFast = false;
    if (stopped || !ready) return;
    const envs = Object.values(useAppStore.getState().environments);
    // A single local desktop with no linked peers has nothing to replicate across devices.
    const loneLocal = envs.length === 1 && envs[0]!.isLocal && envs[0]!.peers.length === 0;
    if (loneLocal) return;
    let started = false;
    for (const env of envs) {
      if (!supported(env)) continue;
      const running = inFlight.get(env.id);
      if (running !== undefined) {
        // A nudge that arrives mid-exchange must not be dropped: run again once that exchange settles,
        // at the speed that nudge asked for.
        followUpWhenFinished(env.id, running, wasFast);
        continue;
      }
      started = true;
      void exchange(env).catch((error: unknown) => {
        if (error instanceof DOMException && error.name === "QuotaExceededError") lazyToast.error("Offline session storage is full.", { id: "session-quota" });
        else console.warn("Session sync failed", error);
      });
    }
    if (started) lastRunAt = Date.now();
  };
  const schedule = (fast = false) => {
    if (timer !== undefined) {
      if (!fast || timerFast) return;
      // A fast nudge upgrades a pending slow one; last-run time is irrelevant to it.
      window.clearTimeout(timer);
      timerFast = true;
      timer = window.setTimeout(run, FAST_RELAY_MS);
      return;
    }
    timerFast = fast;
    if (fast) {
      timer = window.setTimeout(run, FAST_RELAY_MS);
      return;
    }
    // Deferred, not dropped: the exchange still happens once the throttle window since the last run closes.
    const throttled = lastRunAt === null ? 0 : NONFAST_THROTTLE_MS - (Date.now() - lastRunAt);
    timer = window.setTimeout(run, Math.max(NORMAL_RELAY_MS, throttled));
  };
  relayNudge = schedule;
  const detach = useAppStore.subscribe((state, last) => {
    if (state.environments !== last.environments) {
      let cleared = false;
      let becameOpen = false;
      let topologyChanged = false;
      for (const [hostId, env] of Object.entries(state.environments)) {
        const prev = last.environments[hostId];
        if (env.status === "open" && prev?.status !== "open") becameOpen = true;
        if (prev === undefined || prev.status !== env.status || prev.peers.length !== env.peers.length) topologyChanged = true;
      }
      for (const hostId of remoteCheckpoints.keys()) {
        if (state.environments[hostId]?.status !== "open") {
          remoteCheckpoints.delete(hostId);
          cleared = true;
        }
      }
      if (cleared) refreshReplicas();
      if (becameOpen || topologyChanged || cleared) schedule(becameOpen);
    }
  });
  const closed = () => {
    pushCloses();
    schedule();
  };
  window.addEventListener("m4code:close", closed);
  const detachSelection = useSelection.subscribe((state) => {
    if (!state.threadId) return;
    const owner = useAppStore.getState().threadHosts[state.threadId];
    if (owner) {
      // Opening a session undoes either skip: an evicted revision and one whose capture hit the storage limit
      // are both wanted now, in memory and in the persisted evictions alike.
      const evictionKey = replicaKey(owner, state.threadId);
      evicted.delete(evictionKey);
      failedCapture.delete(evictionKey);
      persistDeleteEviction(evictionKey);
    }
    schedule(true);
  });
  // Safety-net poll; hosts with `session-replication-v2` already push `replicasChanged`.
  const poll = window.setInterval(run, 60_000);
  void Promise.all([readReplicas(), readEvictions()]).then(async ([rows, evictionRows]) => {
    if (!stopped) {
      for (const row of evictionRows) {
        if (row.kind === "evicted") evicted.set(row.key, row.contentVersion);
        else failedCapture.set(row.key, row.contentVersion);
      }
      install(rows);
      await trimCache();
    }
  }).catch(() => {}).finally(() => { ready = true; run(); });
  return () => {
    stopped = true;
    retryAfter.clear();
    if (relayNudge === schedule) relayNudge = null;
    window.clearTimeout(timer);
    window.clearInterval(poll);
    window.removeEventListener("m4code:close", closed);
    detachSelection();
    detach();
  };
}

type Choice = { title: string; message: string; options: { id: string; name: string }[]; resolve: (value: string | null) => void };
export const useContinuationChoice = create<{ choice: Choice | null }>(() => ({ choice: null }));

function choose(title: string, message: string, options: Choice["options"]): Promise<string | null> {
  return new Promise((resolve) => {
    useContinuationChoice.getState().choice?.resolve(null);
    useContinuationChoice.setState({ choice: { title, message, options, resolve: (value) => {
      useContinuationChoice.setState({ choice: null });
      resolve(value);
    } } });
  });
}

/** The subagents under `id` that still work, at any depth. */
function workingUnder(id: string, threads: AppState["threads"]): number {
  return Object.values(threads)
    .filter((thread) => thread.parentId === id)
    .reduce((count, child) => count + (STALE_BUSY.has(child.status) ? 1 : 0) + workingUnder(child.id, threads), 0);
}

/**
 * Tells the desktop a session came from that it goes on as `continuedAs` on `hostId`, on which that desktop deletes its
 * copy. False when it kept it: it is from before that, or its copy holds something newer.
 */
async function releaseSource(owner: string, id: string, hostId: string, continuedAs: string): Promise<boolean> {
  try {
    const target = useAppStore.getState().environments[hostId];
    if (!target) return false;
    const { rows } = await api.replicasList(headsFor(target), hostId);
    const row = rows.find((one) => one.hostId === hostId && one.id === continuedAs) ?? replicaFor(hostId, continuedAs);
    // The source deletes whatever session the row names, so it has to be the one that was moved.
    if (row?.continuedFrom?.hostId !== owner || row.continuedFrom.id !== id) return false;
    const { moved } = await api.replicasApply([{ ...row, checkpoint: undefined }], [], owner);
    return moved?.includes(id) ?? false;
  } catch (error) {
    console.warn("Could not delete the session that moved", error);
    return false;
  }
}

/**
 * Puts away the old copy of a session that goes on elsewhere, unseen. One whose desktop is away closes, and is deleted
 * there when the relay brings that desktop the session that continues it.
 */
function leaveSource(owner: string, id: string, hostId: string, continuedAs: string): Promise<void> {
  return whileChanging(id, "moved", async () => {
    if (useAppStore.getState().environments[owner]?.status === "open") {
      if (await releaseSource(owner, id, hostId, continuedAs)) return evictCachedThread(id);
    } else {
      // The list has to draw without the session once, or the close below would play its send-off.
      await new Promise((resolve) => window.setTimeout(resolve));
    }
    if (useAppStore.getState().threads[id]) setClosed(id, true);
  });
}

/** Moves a session to another device: it goes on there, and is deleted here with everything still running in it. */
export function continueOnDevice(id: string, hostId: string): Promise<void> {
  return whileChanging(id, "device", () => moveToDevice(id, hostId));
}

async function moveToDevice(id: string, hostId: string): Promise<void> {
  const { environments, threadHosts, threads } = useAppStore.getState();
  const owner = threadHosts[id];
  const target = environments[hostId];
  if (!target || !owner || !supported(target)) {
    throw new Error("Link both desktops and update m4code first.");
  }
  const source = environments[owner];
  if (source?.status === "open" && !supported(source)) throw new Error("Update m4code on the source desktop first.");
  if (source && supported(source)) await exchange(source, id);
  if (source?.status !== "open") await exchange(target, id);
  const row = replicaFor(owner, id);
  if (!row?.summary || !row.checkpoint?.chunks) throw new Error("No complete conversation is available yet.");
  if (source?.status === "open" && (active(row) || row.contentVersion !== row.checkpoint.version)) throw new Error("Wait for the current turn to finish.");
  // A session with no project goes on as one.
  let projectId: string | null = null;
  if (row.summary.projectId !== null) {
    const projects = target.projects.filter((p) => p.trusted);
    if (!projects.length) throw new Error("Add a trusted project on the destination first.");
    const match = projects.filter((p) => p.name === row?.projectName);
    projectId = match.length === 1 ? match[0]!.id : await choose(`Continue on ${target.name}`,
      `Choose the local project for ${row.projectName ?? row.summary.title}. Files stay on the original desktop.`,
      projects.map((p) => ({ id: p.id, name: p.path })));
    if (!projectId) return;
  }
  const working = workingUnder(id, threads);
  if (working > 0 && !await choose(`Continue on ${target.name}?`,
    `${plural(working, "subagent is", "subagents are")} still working on ${row.hostName}. Continuing stops ${working === 1 ? "it" : "them"}, and unfinished work does not come along.`,
    [{ id: "yes", name: "Continue" }])) return;
  if ((await send(hostId, [row], [], { allowForeign: true })).length) throw new Error("Link these desktops before continuing.");
  const params = { hostId: owner, id, version: row.checkpoint.version, projectId };
  let result = await api.replicasContinue(params, hostId);
  if ("warning" in result) {
    if (!await choose(`Continue on ${target.name}?`, result.warning, [{ id: "yes", name: "Continue" }])) return;
    result = await api.replicasContinue({ ...params, confirmed: true }, hostId);
  }
  if (!("thread" in result)) throw new Error(result.warning);
  // The draft was typed under the old session id; carry it to the continued session before selecting it, so the
  // composer that opens for the new id reads it rather than starting empty.
  moveDraft(localDrafts(), id, result.thread.id);
  useAppStore.getState().applyEnvironmentEvent(hostId, { type: "thread", seq: 0, thread: result.thread });
  useSelection.getState().select(result.thread.id);
  // The conversation goes on in one place: left there, the old copy stayed listed beside it and its subagents woke it.
  void leaveSource(owner, id, hostId, result.thread.id);
  void trimCache().catch(storageFailure);
}
