import type { NetworkAccess, NetworkMember } from "@/protocol/NetworkMember";

import * as d from "../store/decode.ts";
import type { Db } from "../store/db.ts";
import { newer } from "./order.ts";

/**
 * Who is in the network, and what each computer may do: every rule about trust between computers is here.
 *
 * Full members hand each other this list with every sync, and the last change to a member wins. A token is what gives
 * access; the list says who may be given one, and which are void. So a computer never needs to ask another whether to
 * trust somebody, and one that was off when a member was removed catches up at its next sync.
 *
 * Clocks differ, so a member's stamps (`updatedAt`, `revokedAt`) are only ever compared with each other and are kept
 * exactly as they were made; each change is stamped past the one it replaces. When tokens were given is a matter of this
 * computer's own clock, so what a new `revokedAt` voids here is fixed once, when it is first heard of (`voidedAt`).
 *
 * A computer linked before this list existed has no entry, and counts as a full member.
 */

const SCOPE = "network";
/**
 * A stamp further ahead than this is not taken yet, so no change can be made that nobody could ever replace. One that
 * removes or lowers a member may be twice as far: it is stamped past what it replaces, and must never be the one refused.
 */
const MAX_AHEAD = 24 * 60 * 60_000;
const keyOf = (kind: NetworkMember["kind"], id: string): string => `${kind}:${id}`;

export const access = d.variant<NetworkAccess>(["full", "controlled"]);
const kind = d.variant<NetworkMember["kind"]>(["host", "client"]);

export const networkMember: d.Decoder<NetworkMember> = (raw) => {
  const p = d.object(raw);
  return {
    kind: d.required(p, "kind", kind),
    id: d.required(p, "id", d.id),
    name: d.required(p, "name", d.label),
    access: d.required(p, "access", access),
    removed: d.required(p, "removed", d.boolean),
    joinedAt: d.required(p, "joinedAt", d.i64),
    addedBy: d.maybe(p, "addedBy", d.label),
    revokedAt: d.maybe(p, "revokedAt", d.i64),
    updatedAt: d.required(p, "updatedAt", d.i64),
    origin: d.required(p, "origin", d.id),
  };
};

export interface NetworkNeeds {
  readonly db: Db;
  readonly environmentId: string;
  readonly now?: () => number;
}

export type Network = ReturnType<typeof createNetwork>;

export function createNetwork({ db, environmentId, now = Date.now }: NetworkNeeds) {
  const get = (of: NetworkMember["kind"], id: string): NetworkMember | null =>
    d.attempt(networkMember, db.setting(SCOPE, keyOf(of, id)));
  /** Tokens given to it here up to then are void, by this computer's own clock. Kept beside the entry, never sent. */
  const voidedAt = (of: NetworkMember["kind"], id: string): number | null =>
    d.attempt((raw) => d.maybe(d.object(raw), "voidedAt", d.i64), db.setting(SCOPE, keyOf(of, id)));
  const put = (member: NetworkMember, voided = voidedAt(member.kind, member.id)): NetworkMember => {
    db.setSetting(SCOPE, keyOf(member.kind, member.id), { ...member, voidedAt: voided });
    return member;
  };
  const members = (): NetworkMember[] =>
    db.settingsInScope(SCOPE).flatMap(([, raw]) => {
      const member = d.attempt(networkMember, raw);
      return member === null ? [] : [member];
    });
  /** Stamped after what it replaces, so it wins everywhere the old entry reached. */
  const change = (old: NetworkMember | null, next: Omit<NetworkMember, "updatedAt" | "origin">, voided?: number): NetworkMember =>
    put({ ...next, updatedAt: Math.max(now(), (old?.updatedAt ?? 0) + 1), origin: environmentId }, voided);

  const accessOf = (hostId: string): NetworkAccess => get("host", hostId)?.access ?? "full";
  const isRemoved = (of: NetworkMember["kind"], id: string): boolean => get(of, id)?.removed ?? false;

  return {
    members,
    get,
    accessOf,
    isRemoved,
    voidedAt,
    /** What this computer itself may do. A controlled one adds, removes and changes nobody. */
    own: (): NetworkAccess => accessOf(environmentId),
    /** Whether another computer may be given a token here, and be believed about settings, skills and members. */
    trusts: (hostId: string): boolean => !isRemoved("host", hostId) && accessOf(hostId) === "full",
    /** Somebody joined by a code. Call only once the code was redeemed: this lets a removed member back in. */
    join: (of: NetworkMember["kind"], id: string, name: string, level: NetworkAccess, addedBy: string | null): NetworkMember => {
      const old = get(of, id);
      if (old !== null && !old.removed && old.access === level) return old;
      const joinedAt = Math.max(now(), (old?.joinedAt ?? 0) + 1);
      return change(old, { kind: of, id, name, access: level, removed: false, joinedAt, addedBy, revokedAt: old?.revokedAt ?? null });
    },
    setAccess: (hostId: string, name: string, level: NetworkAccess): NetworkMember => {
      const old = get("host", hostId);
      return change(old, { kind: "host", id: hostId, name, access: level, removed: old?.removed ?? false, joinedAt: old?.joinedAt ?? 0, addedBy: old?.addedBy ?? null, revokedAt: old?.revokedAt ?? null });
    },
    remove: (of: NetworkMember["kind"], id: string, name: string): NetworkMember => {
      const old = get(of, id);
      return change(old, { kind: of, id, name: old?.name ?? name, access: old?.access ?? "full", removed: true, joinedAt: old?.joinedAt ?? 0, addedBy: old?.addedBy ?? null, revokedAt: Math.max(now(), (old?.revokedAt ?? 0) + 1) }, now());
    },
    /**
     * Takes in another member's list. `sender` is the computer it came from, or null for a paired client. Only pass a
     * list from a sender this host `trusts`. Answers the entries that changed, and which of them just joined.
     */
    merge: (incoming: readonly NetworkMember[], sender: string | null): { changed: NetworkMember[]; joined: NetworkMember[] } => {
      const changed: NetworkMember[] = [];
      const joined: NetworkMember[] = [];
      for (const entry of incoming) {
        const lowers = entry.removed || entry.access === "controlled";
        const latest = now() + (lowers ? 2 * MAX_AHEAD : MAX_AHEAD);
        if (entry.id === "" || Math.max(entry.updatedAt, entry.revokedAt ?? 0, entry.joinedAt) > latest) continue;
        const old = get(entry.kind, entry.id);
        // A member may step down or leave. That it is full, or in at all, only another one can say: it may have been
        // removed while this computer was off, and be the first one met since.
        const itself = entry.kind === "host" && entry.id === sender;
        if (itself && (!lowers || (old?.removed === true && !entry.removed))) continue;
        const wins = old === null || newer(entry.updatedAt, entry.origin, old.updatedAt, old.origin);
        // Only a revocation not heard of before voids anything: the same one again must not reach tokens given since.
        const heard = entry.revokedAt !== null && entry.revokedAt > (old?.revokedAt ?? -1);
        const revokedAt = heard ? entry.revokedAt : (old?.revokedAt ?? null);
        const before = voidedAt(entry.kind, entry.id);
        const voided = heard ? now() : before;
        if (!wins) {
          // The newer entry stays, but a void token stays void whichever entry won.
          if (heard) put({ ...old!, revokedAt }, voided);
          continue;
        }
        const member = put({ ...entry, revokedAt }, voided);
        changed.push(member);
        if (!member.removed && member.joinedAt > (old?.joinedAt ?? 0)) joined.push(member);
      }
      return { changed, joined };
    },
    /** The user let this computer in again, by a member whose entry for it is stamped `stamp`: older removals are void. */
    readmit: (name: string, stamp: number): void => {
      const old = get("host", environmentId);
      if (stamp > now() + MAX_AHEAD || (old !== null && old.updatedAt >= stamp)) return;
      put({ kind: "host", id: environmentId, name, access: old?.access ?? "full", removed: false, joinedAt: stamp, addedBy: null, revokedAt: old?.revokedAt ?? null, updatedAt: stamp, origin: environmentId });
    },
    /** This computer left or was removed: the others are no longer its business. */
    clear: (): void => {
      db.write("DELETE FROM settings_kv WHERE scope = ?1", SCOPE);
    },
  };
}
