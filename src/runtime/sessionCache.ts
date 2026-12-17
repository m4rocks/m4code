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
  if (!(id in remembered)) return;
  const { [id]: _gone, ...rest } = remembered;
  remembered = rest;
  persist();
}

/** Keep offline choices separate from snapshots, which any linked desktop can replace. */
interface PendingArchive {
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
  const remaining = pendingArchives(host).filter((row) => row.id !== thread.id);
  saveArchives(host, [...remaining, { id: thread.id, archivedAt, lastActivity: thread.lastActivity }]);
}

export async function syncArchives(
  host: string,
  threads: readonly ThreadSummary[],
  triage: (id: string, action: "archive" | "unarchive") => Promise<null>,
): Promise<void> {
  const pending = pendingArchives(host);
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
