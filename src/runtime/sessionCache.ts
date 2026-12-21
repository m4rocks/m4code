import type { ArchiveChange } from "@/protocol/ArchiveChange";
import type { Replica } from "@/protocol/Replica";
import type { ThreadSummary } from "@/protocol/ThreadSummary";

/**
 * The sessions this client last saw on each remote desktop, so they stay listed (marked offline) while that desktop is
 * away or this client cannot reach it, rather than vanishing until it is back.
 */

const STORAGE_KEY = "m4code.sessions";
/** As many as a peer passes on (`SHARED_THREADS` in `peers.rs`). */
const PER_HOST = 100;

export interface RememberedHost {
  name: string;
  threads: ThreadSummary[];
}

export const replicas = new Map<string, Replica>();

export function replicaKey(host: string, id: string): string {
  return JSON.stringify([host, id]);
}

export function replicaFor(host: string, id: string): Replica | undefined {
  return replicas.get(replicaKey(host, id));
}

let remembered: Record<string, RememberedHost> = load();

function load(): Record<string, RememberedHost> {
  try {
    const parsed = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "{}") as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    const out: Record<string, RememberedHost> = {};
    for (const [id, host] of Object.entries(parsed as Record<string, Partial<RememberedHost>>)) {
      if (typeof host?.name === "string" && Array.isArray(host.threads)) out[id] = { name: host.name, threads: host.threads };
    }
    return out;
  } catch {
    return {};
  }
}

function persist(): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(remembered));
  } catch {
    // Private browsing or a full quota: remembered for this page's life only.
  }
}

export function rememberedHosts(): Readonly<Record<string, RememberedHost>> {
  return remembered;
}

/** Keeps a desktop's most recent sessions (including archived), as a peer passes them on. */
export function rememberHost(id: string, name: string, threads: readonly ThreadSummary[]): void {
  const kept = [...threads]
    .sort((a, b) => b.lastActivity - a.lastActivity)
    .slice(0, PER_HOST);
  const previous = remembered[id];
  if (previous?.name === name && JSON.stringify(previous.threads) === JSON.stringify(kept)) return;
  remembered = { ...remembered, [id]: { name, threads: kept } };
  persist();
}

export function forgetHost(id: string): void {
  for (const [key, row] of replicas) if (row.hostId === id) replicas.delete(key);
  try { localStorage.removeItem(archiveKey(id)); } catch { /* Storage is unavailable. */ }
  if (!(id in remembered)) return;
  const { [id]: _gone, ...rest } = remembered;
  remembered = rest;
  persist();
}

/** Keep offline choices separate from snapshots, which any linked desktop can replace. */
export interface PendingArchive extends Partial<ArchiveChange> {
  id: string;
  archivedAt: number | null;
  lastActivity: number;
}

const archiveKey = (host: string) => `m4code.archives.${host}`;

export function pendingArchives(host: string): PendingArchive[] {
  try {
    const rows: unknown = JSON.parse(localStorage.getItem(archiveKey(host)) ?? "[]");
    return Array.isArray(rows) ? rows.filter((row) =>
      typeof row?.id === "string" && Number.isFinite(row.lastActivity) &&
      (row.archivedAt === null || Number.isFinite(row.archivedAt))) : [];
  } catch {
    return [];
  }
}

function saveArchives(host: string, rows: PendingArchive[]): void {
  if (rows.length) localStorage.setItem(archiveKey(host), JSON.stringify(rows));
  else localStorage.removeItem(archiveKey(host));
}

export function queueArchive(host: string, thread: ThreadSummary, archivedAt: number | null): void {
  const previous = pendingArchives(host).find((row) => row.id === thread.id);
  const replica = replicaFor(host, thread.id);
  const guard = replica?.guard;
  const change = { id: thread.id, archivedAt, lastActivity: thread.lastActivity };
  if (guard === undefined) {
    saveArchives(host, [...pendingArchives(host).filter((row) => row.id !== thread.id), change]);
    return;
  }
  acceptChange({ ...change, hostId: host, guard, op: crypto.randomUUID(), order: Math.max(previous?.order ?? 0, replica?.decision?.order ?? 0) + 1 });
  window.dispatchEvent(new Event("m4code:archive"));
}

export function superseded(edit: ArchiveChange): boolean {
  const row = replicaFor(edit.hostId, edit.id);
  const old = row?.decision;
  return row?.summary === null || (row?.guard ?? 0) > edit.guard ||
    (old?.guard === edit.guard && (old.order > edit.order || (old.order === edit.order && old.op >= edit.op)));
}

export function acceptChange(edit: ArchiveChange): boolean {
  if (superseded(edit)) return false;
  const rows = pendingArchives(edit.hostId);
  const old = rows.find((row) => row.id === edit.id);
  if (old?.guard !== undefined && (old.guard > edit.guard ||
    (old.guard === edit.guard && ((old.order ?? 0) > edit.order ||
      (old.order === edit.order && (old.op ?? "") >= edit.op))))) return false;
  saveArchives(edit.hostId, [...rows.filter((row) => row.id !== edit.id), edit]);
  return true;
}

export function acknowledge(edit: ArchiveChange): void {
  saveArchives(edit.hostId, pendingArchives(edit.hostId).filter((row) => row.op !== edit.op));
}

export function pendingArchiveApplies(row: PendingArchive, hostId: string, summary: ThreadSummary): boolean {
  if (row.id !== summary.id || row.lastActivity < summary.lastActivity) return false;
  if (row.hostId === hostId && row.guard !== undefined && row.op !== undefined && row.order !== undefined) {
    return !superseded(row as ArchiveChange);
  }
  const replica = replicaFor(hostId, summary.id);
  return row.guard === undefined || !replica || row.guard >= replica.guard;
}

export function upgradePendingArchives(row: Replica): boolean {
  const rows = pendingArchives(row.hostId);
  const unguarded = rows.find((entry) => entry.id === row.id && entry.guard === undefined);
  if (!unguarded) return false;
  const remaining = rows.filter((entry) => !(entry.id === row.id && entry.guard === undefined));
  saveArchives(row.hostId, remaining);
  if (row.summary !== null && row.summary.lastActivity <= unguarded.lastActivity) {
    acceptChange({
      ...unguarded,
      hostId: row.hostId,
      guard: row.guard,
      op: crypto.randomUUID(),
      order: (row.decision?.order ?? 0) + 1,
    });
  }
  return true;
}

export function archiveChanges(host: string): ArchiveChange[] {
  return pendingArchives(host).filter((row): row is ArchiveChange =>
    row.hostId === host && row.guard !== undefined && row.op !== undefined && row.order !== undefined);
}

export async function syncArchives(
  host: string,
  threads: readonly ThreadSummary[],
  triage: (id: string, action: "archive" | "unarchive") => Promise<null>,
): Promise<void> {
  const pending = pendingArchives(host).filter((row) => row.guard === undefined);
  if (!pending.length) return;
  await Promise.all(pending.map(async ({ id, archivedAt, lastActivity }) => {
    const thread = threads.find((item) => item.id === id);
    try {
      // Never hide work that arrived while this desktop was away.
      if (thread && thread.lastActivity <= lastActivity && (thread.archivedAt === null) !== (archivedAt === null)) {
        await triage(id, archivedAt === null ? "unarchive" : "archive");
      }
      // A newer choice may have been saved while the request was in flight.
      saveArchives(host, pendingArchives(host).filter((row) =>
        row.id !== id || row.archivedAt !== archivedAt || row.lastActivity !== lastActivity));
    } catch {
      // Keep the choice for the next welcome if the connection dropped during the write.
    }
  }));
}
