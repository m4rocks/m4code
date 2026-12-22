import { afterEach, describe, expect, it } from "vite-plus/test";

import type { Replica } from "@/protocol/Replica";
import type { ThreadSummary } from "@/protocol/ThreadSummary";

import { mergeReplica } from "./replicaDb";
import { isReplicaRow, migrateReplica } from "./sessionMigration";
import {
  acceptChange,
  closeChanges,
  forgetHost,
  pendingCloseApplies,
  pendingCloses,
  queueClose,
  replicaKey,
  replicas,
  superseded,
  upgradePendingCloses,
} from "./sessionCache";

const summary = { id: "session", title: "Work", lastActivity: 20 } as ThreadSummary;
const row: Replica = {
  hostId: "buzzard", hostName: "Buzzard", id: summary.id, version: 5, contentVersion: 3, floor: 1, guard: 4, summary, projectName: null,
  checkpoint: { savedAt: 123, version: 3, blocks: ["block"], chunks: ["[]"], dirty: null, head: null, branch: null },
};

afterEach(() => forgetHost(row.hostId));

describe("offline replication", () => {
  it("can finish an older transfer under a newer summary without overwriting the title", () => {
    const current = { ...row, version: 6, summary: { ...summary, title: "New title" }, checkpoint: undefined };
    expect(mergeReplica(current, row)).toEqual({ ...current, checkpoint: row.checkpoint });
    expect(mergeReplica(row, current)).toEqual({ ...current, checkpoint: row.checkpoint });
  });

  it("drops pre-rewind history and never revives a deleted session", () => {
    const rewound = { ...row, version: 7, contentVersion: 4, floor: 4, checkpoint: undefined };
    expect(mergeReplica(row, rewound)?.checkpoint).toBeUndefined();
    expect(mergeReplica(rewound, row)).toBeNull();
    const removed = mergeReplica(row, { ...rewound, summary: null })!;
    expect(removed.checkpoint).toBeUndefined();
    expect(mergeReplica(removed, { ...row, version: 10 })).toBeNull();
  });

  it("orders a relayed undo after the observed decision and ignores a duplicate arriving late", () => {
    const key = JSON.stringify([row.hostId, row.id]);
    const decision = { id: row.id, hostId: row.hostId, guard: 4, op: "first", order: 6, lastActivity: 20, closedAt: 100 };
    replicas.set(key, { ...row, decision });
    queueClose(row.hostId, summary, null);
    expect(closeChanges(row.hostId)[0]).toMatchObject({ order: 7, closedAt: null });
    expect(acceptChange(decision)).toBe(false);
    expect(superseded({ ...decision, guard: 5, order: 1 })).toBe(false);
    replicas.set(key, { ...row, guard: 5 });
    expect(superseded(closeChanges(row.hostId)[0]!)).toBe(true);
  });

  it("upgrades an unguarded offline close once replica metadata arrives and drops stale ones", () => {
    queueClose(row.hostId, summary, 55);
    expect(closeChanges(row.hostId)).toHaveLength(0);
    expect(pendingCloses(row.hostId)).toHaveLength(1);

    replicas.set(replicaKey(row.hostId, row.id), row);
    expect(upgradePendingCloses(row)).toBe(true);
    const upgraded = closeChanges(row.hostId);
    expect(upgraded).toHaveLength(1);
    expect(upgraded[0]).toMatchObject({ hostId: row.hostId, id: row.id, guard: row.guard, closedAt: 55, order: 1 });

    // An unguarded close older than the incoming replica is dropped instead of hiding newer work.
    forgetHost(row.hostId);
    queueClose(row.hostId, { ...summary, lastActivity: 10 }, 55);
    replicas.set(replicaKey(row.hostId, row.id), row);
    expect(upgradePendingCloses(row)).toBe(true);
    expect(closeChanges(row.hostId)).toHaveLength(0);
    expect(pendingCloses(row.hostId)).toHaveLength(0);
  });

  it("does not apply a pending close that was superseded by the replica decision", () => {
    const decision = { id: row.id, hostId: row.hostId, guard: 4, op: "second", order: 2, lastActivity: 20, closedAt: null };
    const stale = { id: row.id, hostId: row.hostId, guard: 4, op: "first", order: 1, lastActivity: 20, closedAt: 100 };
    replicas.set(replicaKey(row.hostId, row.id), { ...row, decision });
    expect(pendingCloseApplies(stale, row.hostId, summary)).toBe(false);
    expect(pendingCloseApplies({ ...stale, order: 3, op: "third" }, row.hostId, summary)).toBe(true);
  });

  it("migrates pre-close replica metadata without changing checkpoint data", () => {
    const legacy = {
      ...row,
      summary: { ...summary, status: "closed", archivedAt: 42 },
      decision: { hostId: row.hostId, id: row.id, guard: 4, order: 1, op: "old", archivedAt: 42, lastActivity: 20 },
    } as unknown as Replica;
    const migrated = migrateReplica(legacy);
    expect(migrated.summary).toMatchObject({ closedAt: 42, status: "stopped" });
    expect(migrated.summary).not.toHaveProperty("archivedAt");
    expect(migrated.decision).toMatchObject({ closedAt: 42 });
    expect(migrated.decision).not.toHaveProperty("archivedAt");
    expect(migrated.checkpoint).toBe(row.checkpoint);
    expect(migrateReplica(row)).toBe(row);
  });

  it("rejects malformed replica containers before legacy migration", () => {
    expect(isReplicaRow(row)).toBe(true);
    expect(isReplicaRow(null)).toBe(false);
    expect(isReplicaRow({ ...row, summary: undefined })).toBe(false);
    expect(isReplicaRow({ ...row, decision: 42 })).toBe(false);
  });

  it("migrates the legacy pending queue and preserves an explicit reopen", () => {
    const key = `m4code.archives.${row.hostId}`;
    localStorage.setItem(key, JSON.stringify([
      { id: "closed", archivedAt: 42, lastActivity: 20 },
      { id: "reopened", archivedAt: 42, closedAt: null, lastActivity: 20 },
    ]));
    expect(pendingCloses(row.hostId)).toEqual([
      expect.objectContaining({ id: "closed", closedAt: 42 }),
      expect.objectContaining({ id: "reopened", closedAt: null }),
    ]);
    expect(localStorage.getItem(key)).toBeNull();
    expect(localStorage.getItem(`m4code.closes.${row.hostId}`)).not.toBeNull();
  });
});
