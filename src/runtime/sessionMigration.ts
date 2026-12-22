import type { CloseChange } from "@/protocol/CloseChange";
import type { Replica } from "@/protocol/Replica";
import type { ThreadSummary } from "@/protocol/ThreadSummary";

type LegacyThreadSummary = Omit<ThreadSummary, "closedAt" | "status"> & {
  archivedAt?: number | null;
  closedAt?: number | null;
  status: ThreadSummary["status"] | "closed";
};

type LegacyCloseChange = Omit<CloseChange, "closedAt"> & {
  archivedAt?: number | null;
  closedAt?: number | null;
};

type LegacyReplica = Omit<Replica, "summary" | "decision"> & {
  summary: ThreadSummary | LegacyThreadSummary | null;
  decision?: CloseChange | LegacyCloseChange | null;
};

const hasOwn = (value: object, key: string): boolean => Object.prototype.hasOwnProperty.call(value, key);
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The container shape needed before legacy fields can be migrated without throwing. */
export function isReplicaRow(value: unknown): value is Replica {
  if (!isRecord(value) || typeof value.hostId !== "string" || typeof value.id !== "string") return false;
  if (!("summary" in value) || !(value.summary === null || isRecord(value.summary))) return false;
  return value.decision === undefined || value.decision === null || isRecord(value.decision);
}

/** Convert the pre-close cache shape without changing rows already in the current shape. */
export function migrateThreadSummary(thread: ThreadSummary | LegacyThreadSummary): ThreadSummary {
  const legacy = thread as LegacyThreadSummary;
  if (!hasOwn(legacy, "archivedAt") && legacy.status !== "closed") return thread as ThreadSummary;
  const { archivedAt, ...rest } = legacy;
  return {
    ...rest,
    closedAt: hasOwn(legacy, "closedAt") ? (legacy.closedAt ?? null) : (archivedAt ?? null),
    status: legacy.status === "closed" ? "stopped" : legacy.status,
  } as ThreadSummary;
}

/** Convert a pending decision, preserving an explicit null reopen over an older timestamp. */
export function migrateCloseChange(change: CloseChange | LegacyCloseChange): CloseChange {
  const legacy = change as LegacyCloseChange;
  if (!hasOwn(legacy, "archivedAt")) return change as CloseChange;
  const { archivedAt, ...rest } = legacy;
  return {
    ...rest,
    closedAt: hasOwn(legacy, "closedAt") ? (legacy.closedAt ?? null) : (archivedAt ?? null),
  } as CloseChange;
}

/** Convert cached metadata while leaving hash-addressed checkpoint chunks untouched. */
export function migrateReplica(replica: Replica | LegacyReplica): Replica {
  const row = replica as LegacyReplica;
  const summary = row.summary === null ? null : migrateThreadSummary(row.summary);
  const decision = row.decision == null ? row.decision : migrateCloseChange(row.decision);
  if (summary === row.summary && decision === row.decision) return replica as Replica;
  return { ...row, summary, decision } as Replica;
}
