import { afterEach, describe, expect, it } from "vite-plus/test";

import type { Replica } from "@/protocol/Replica";
import type { ThreadSummary } from "@/protocol/ThreadSummary";

import { mergeReplica } from "./replicaDb";
import {
  acceptChange,
  archiveChanges,
  forgetHost,
  pendingArchiveApplies,
  pendingArchives,
  queueArchive,
  replicaKey,
  replicas,
  superseded,
  upgradePendingArchives,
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
    const decision = { id: row.id, hostId: row.hostId, guard: 4, op: "first", order: 6, lastActivity: 20, archivedAt: 100 };
    replicas.set(key, { ...row, decision });
    queueArchive(row.hostId, summary, null);
    expect(archiveChanges(row.hostId)[0]).toMatchObject({ order: 7, archivedAt: null });
    expect(acceptChange(decision)).toBe(false);
    expect(superseded({ ...decision, guard: 5, order: 1 })).toBe(false);
    replicas.set(key, { ...row, guard: 5 });
    expect(superseded(archiveChanges(row.hostId)[0]!)).toBe(true);
  });

  it("upgrades an unguarded offline archive once replica metadata arrives and drops stale ones", () => {
    queueArchive(row.hostId, summary, 55);
    expect(archiveChanges(row.hostId)).toHaveLength(0);
    expect(pendingArchives(row.hostId)).toHaveLength(1);

    replicas.set(replicaKey(row.hostId, row.id), row);
    expect(upgradePendingArchives(row)).toBe(true);
    const upgraded = archiveChanges(row.hostId);
    expect(upgraded).toHaveLength(1);
    expect(upgraded[0]).toMatchObject({ hostId: row.hostId, id: row.id, guard: row.guard, archivedAt: 55, order: 1 });

    // An unguarded archive older than the incoming replica is dropped instead of hiding newer work.
    forgetHost(row.hostId);
    queueArchive(row.hostId, { ...summary, lastActivity: 10 }, 55);
    replicas.set(replicaKey(row.hostId, row.id), row);
    expect(upgradePendingArchives(row)).toBe(true);
    expect(archiveChanges(row.hostId)).toHaveLength(0);
    expect(pendingArchives(row.hostId)).toHaveLength(0);
  });

  it("does not apply a pending archive that was superseded by the replica decision", () => {
    const decision = { id: row.id, hostId: row.hostId, guard: 4, op: "second", order: 2, lastActivity: 20, archivedAt: null };
    const stale = { id: row.id, hostId: row.hostId, guard: 4, op: "first", order: 1, lastActivity: 20, archivedAt: 100 };
    replicas.set(replicaKey(row.hostId, row.id), { ...row, decision });
    expect(pendingArchiveApplies(stale, row.hostId, summary)).toBe(false);
    expect(pendingArchiveApplies({ ...stale, order: 3, op: "third" }, row.hostId, summary)).toBe(true);
  });
});
