import type { HostDescriptor } from "@/protocol/HostDescriptor";
import type { NetworkAccess } from "@/protocol/NetworkMember";
import type { PeerSummary } from "@/protocol/PeerSummary";
import type { Welcome } from "@/protocol/Welcome";

import { useHosts } from "./hosts";
import type { ConnectionStatus } from "./rpc";

/** Pure network rules shared by the store, relay and runtime without creating an import circle. */

export interface PeerClaim { access: NetworkAccess; since: number; }

export interface NetworkEnvironment {
  id: string; name?: string; status: ConnectionStatus; access?: NetworkAccess;
  claims?: Record<string, PeerClaim>; openSince?: number | null; peers: readonly PeerSummary[];
  welcome: Welcome | null; isLocal?: boolean; url?: string; address?: string | null;
}

/** Whether a host says it runs without a window, as a server does. */
export const isHeadless = (host: HostDescriptor | undefined): boolean => host?.capabilities.includes("headless") === true;

export type NetworkEnvironments = Readonly<Record<string, NetworkEnvironment>>;
export interface AccessConflict { firstId: string; secondId: string; }

const QUESTION_DELAY_MS = 45_000;
const NO_CLAIMS: Record<string, PeerClaim> = {};

interface Dispute { accuser: string; accused: string; questionAt: number; }

/** Live disputes: S is open, not controlled, and says open, non-local, non-controlled T is controlled. */
function disputesIn(environments: NetworkEnvironments): Dispute[] {
  const controlled = new Set(useHosts.getState().controlled);
  const out: Dispute[] = [];
  for (const s of Object.values(environments)) {
    if (s.status !== "open" || controlled.has(s.id)) continue;
    for (const [target, claim] of Object.entries(s.claims ?? NO_CLAIMS)) {
      if (claim.access !== "controlled" || target === s.id) continue;
      const t = environments[target];
      if (t === undefined || t.status !== "open" || t.isLocal === true) continue;
      if (controlled.has(target)) continue;
      const mutual = (t.claims ?? NO_CLAIMS)[s.id]?.access === "controlled";
      // Not since T connected: one that keeps reconnecting would put the question off for ever.
      const since = Math.max(s.openSince ?? 0, claim.since);
      out.push({ accuser: s.id, accused: target, questionAt: mutual ? since : since + QUESTION_DELAY_MS });
    }
  }
  return out;
}

function pairOf(a: string, b: string): AccessConflict {
  return a < b ? { firstId: a, secondId: b } : { firstId: b, secondId: a };
}

export function inDisputeIn(environments: NetworkEnvironments, hostId: string): boolean {
  return disputesIn(environments).some((d) => d.accuser === hostId || d.accused === hostId);
}

/** Whether a host's peer list is ignored: believed controlled, or either side of a live dispute. */
export function peerListIgnoredIn(environments: NetworkEnvironments, hostId: string): boolean {
  return useHosts.getState().controlled.includes(hostId) || inDisputeIn(environments, hostId);
}

/** Access is controlled for certainty or for the accused in any live dispute; everything else is full. */
export function accessIn(environments: NetworkEnvironments, hostId: string): NetworkAccess {
  if (useHosts.getState().controlled.includes(hostId)) return "controlled";
  return disputesIn(environments).some((d) => d.accused === hostId) ? "controlled" : "full";
}

/** At most one question at a time: the host in the most disputes first, then ids. */
export function accessConflictsIn(environments: NetworkEnvironments, now = Date.now()): AccessConflict[] {
  const disputes = disputesIn(environments);
  const degree = new Map<string, number>();
  for (const d of disputes) {
    degree.set(d.accuser, (degree.get(d.accuser) ?? 0) + 1);
    degree.set(d.accused, (degree.get(d.accused) ?? 0) + 1);
  }
  const pairs = new Map<string, AccessConflict>();
  for (const d of disputes) {
    if (now < d.questionAt) continue;
    const pair = pairOf(d.accuser, d.accused);
    pairs.set(`${pair.firstId}\u0000${pair.secondId}`, pair);
  }
  if (pairs.size === 0) return [];
  const hosts = [...new Set([...pairs.values()].flatMap((p) => [p.firstId, p.secondId]))];
  hosts.sort((a, b) => (degree.get(b) ?? 0) - (degree.get(a) ?? 0) || a.localeCompare(b));
  const chosen = hosts[0]!;
  const partners = [...pairs.values()]
    .filter((p) => p.firstId === chosen || p.secondId === chosen)
    .map((p) => (p.firstId === chosen ? p.secondId : p.firstId))
    .sort();
  return [pairOf(chosen, partners[0]!)];
}

/** Milliseconds until the next one-sided dispute becomes a question, or null when none is waiting. */
export function nextConflictDelayIn(environments: NetworkEnvironments, now = Date.now()): number | null {
  const delays = disputesIn(environments)
    .map((d) => d.questionAt - now)
    .filter((delay) => delay > 0);
  return delays.length === 0 ? null : Math.max(1, Math.min(...delays));
}

function managerCandidates(environments: NetworkEnvironments, exceptId?: string): NetworkEnvironment[] {
  const controlled = new Set(useHosts.getState().controlled);
  const disputed = new Set<string>();
  for (const d of disputesIn(environments)) {
    disputed.add(d.accuser);
    disputed.add(d.accused);
  }
  return Object.values(environments).filter(
    (env) => env.status === "open" && env.id !== exceptId && !controlled.has(env.id) && !disputed.has(env.id),
  );
}

export function fullHostIn(
  environments: NetworkEnvironments,
  primaryHostId: string | null | undefined,
  exceptId?: string,
): string | null {
  const candidates = managerCandidates(environments, exceptId);
  if (candidates.length === 0) return null;
  return (
    candidates.find((env) => env.isLocal === true)?.id ??
    (primaryHostId && candidates.some((env) => env.id === primaryHostId) ? primaryHostId : null) ??
    candidates[0]!.id
  );
}

export function sameNetwork(anchor: NetworkEnvironment, other: NetworkEnvironment): boolean {
  return (
    anchor.peers.some((peer) => peer.hostId === other.id) ||
    other.peers.some((peer) => peer.hostId === anchor.id)
  );
}

export function unjoinedHostsIn(
  environments: NetworkEnvironments,
  primaryHostId: string | null | undefined,
  pendingHostIds: ReadonlySet<string>,
): { anchorId: string; hostId: string }[] {
  const connected = Object.values(environments).filter((env) => env.status === "open");
  const full = managerCandidates(environments);
  if (full.length === 0) return [];
  let anchor = full.find((env) => env.isLocal === true) ??
    full.find((env) => primaryHostId !== undefined && env.id === primaryHostId) ??
    full[0]!;
  const headless = (env: NetworkEnvironment) => isHeadless(env.welcome?.host);
  if (anchor.peers.length === 0 && headless(anchor) && connected.length === 2) {
    const other = connected.find((env) => env.id !== anchor.id);
    if (other !== undefined && !headless(other) && full.some((env) => env.id === other.id)) anchor = other;
  }
  return connected
    .filter((env) => env.id !== anchor.id && !pendingHostIds.has(env.id) && !sameNetwork(anchor, env))
    .map((env) => ({ anchorId: anchor.id, hostId: env.id }));
}
