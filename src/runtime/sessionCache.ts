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

/** Keeps a desktop's most recent unarchived sessions, as a peer passes them on. */
export function rememberHost(id: string, name: string, threads: readonly ThreadSummary[]): void {
  const kept = threads
    .filter((thread) => thread.archivedAt === null)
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
