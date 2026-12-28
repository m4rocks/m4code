import { expect, test } from "vite-plus/test";

import { decodeSync, describedMachine, newer, clampTimestamp, harnessUpdateState, updateState } from "./wire.ts";

test("sync requires this protocol version and validates nested settings", () => {
  expect(() => decodeSync({ protocolVersion: 1, fromEnvironmentId: "a", fromHostName: "A" })).toThrow("Update m4code");
  expect(decodeSync({ protocolVersion: 2, fromEnvironmentId: "a", fromHostName: "A" })).toMatchObject({
    settings: {},
    skills: {},
    peers: [],
  });
  expect(() =>
    decodeSync({
      protocolVersion: 2,
      fromEnvironmentId: "a",
      fromHostName: "A",
      settings: { scale: { value: 1, updatedAt: "bad", origin: "a" } },
    }),
  ).toThrow();
});
test("future timestamps are clamped and ties use origins", () => {
  expect(clampTimestamp(Number.MAX_SAFE_INTEGER, 1000)).toBe(301000);
  expect(newer(1, "b", 1, "a")).toBe(true);
  expect(newer(1, "a", 1, "b")).toBe(false);
});
test("updateState decodes all fields and rejects bad variants", () => {
  expect(
    updateState({
      canUpdate: true,
      version: "1.0.0",
      status: "ready",
      availableVersion: "1.1.0",
      waitingSessions: 2,
      error: null,
      checkedAt: 1700000000000,
    }),
  ).toEqual({
    canUpdate: true,
    version: "1.0.0",
    status: "ready",
    availableVersion: "1.1.0",
    waitingSessions: 2,
    error: null,
    checkedAt: 1700000000000,
  });
  expect(() =>
    updateState({ canUpdate: true, version: "1.0.0", status: "bogus", availableVersion: null, waitingSessions: 0, error: null, checkedAt: null }),
  ).toThrow();
  expect(() =>
    updateState({ canUpdate: true, version: "1.0.0", status: "idle", availableVersion: null, waitingSessions: -1, error: null, checkedAt: null }),
  ).toThrow();
});
test("sync payload decodes fromUpdate and per-peer update, absent in older hosts", () => {
  const state = { canUpdate: true, version: "1.0.0", status: "idle", availableVersion: null, waitingSessions: 0, error: null, checkedAt: null };
  const withUpdates = decodeSync({
    protocolVersion: 2,
    fromEnvironmentId: "a",
    fromHostName: "A",
    fromUpdate: state,
    peers: [{ hostId: "b", hostName: "B", address: "http://127.0.0.1:1", update: state }],
  });
  expect(withUpdates.fromUpdate).toEqual(state);
  expect(withUpdates.peers[0]!.update).toEqual(state);
  const without = decodeSync({
    protocolVersion: 2,
    fromEnvironmentId: "a",
    fromHostName: "A",
    peers: [{ hostId: "b", hostName: "B", address: "http://127.0.0.1:1" }],
  });
  expect(without.fromUpdate).toBeNull();
  expect(without.peers[0]!.update).toBeNull();
});

test("sync payload decodes network members and skips invalid ones", () => {
  const member = {
    kind: "host",
    id: "b",
    name: "B",
    access: "controlled",
    removed: false,
    joinedAt: 10,
    addedBy: null,
    revokedAt: null,
    updatedAt: 20,
    origin: "a",
  };
  const decoded = decodeSync({
    protocolVersion: 2,
    fromEnvironmentId: "a",
    fromHostName: "A",
    network: [member, { kind: "host", id: "broken" }, { ...member, id: "c", access: "nope" }, { ...member, id: "d" }],
  });
  expect(decoded.network).toEqual([member, { ...member, id: "d" }]);
  expect(decodeSync({ protocolVersion: 2, fromEnvironmentId: "a", fromHostName: "A" }).network).toEqual([]);
  expect(() =>
    decodeSync({ protocolVersion: 2, fromEnvironmentId: "a", fromHostName: "A", network: "not a list" }),
  ).toThrow();
});

test("harnessUpdateState decodes every field and rejects bad ones", () => {
  const entry = {
    harness: "claude",
    name: "Claude Code",
    current: "1.0.0",
    latest: "1.1.0",
    canUpdate: true,
    selfUpdates: false,
    status: "ready",
    waitingSessions: 0,
    error: null,
    checkedAt: 1700000000000,
    updatedAt: 42,
  };
  expect(harnessUpdateState(entry)).toEqual(entry);
  expect(() => harnessUpdateState({ ...entry, harness: "nope" })).toThrow();
  expect(() => harnessUpdateState({ ...entry, status: "bogus" })).toThrow();
  expect(() => harnessUpdateState({ ...entry, waitingSessions: -1 })).toThrow();
  expect(() => harnessUpdateState({ ...entry, canUpdate: "yes" })).toThrow();
});

test("updateState decodes optional harnesses and omits them when absent", () => {
  const app = { canUpdate: true, version: "1.0.0", status: "idle", availableVersion: null, waitingSessions: 0, error: null, checkedAt: null };
  const entry = {
    harness: "claude",
    name: "Claude Code",
    current: "1.0.0",
    latest: "1.1.0",
    canUpdate: true,
    selfUpdates: false,
    status: "ready",
    waitingSessions: 2,
    error: null,
    checkedAt: null,
  };
  // A peer that omits harnesses (an older host) still decodes.
  expect(updateState(app)).toEqual(app);
  expect(updateState({ ...app, harnesses: [] })).toEqual({ ...app, harnesses: [] });
  expect(updateState({ ...app, harnesses: [entry] })).toEqual({ ...app, harnesses: [entry] });
  expect(() => updateState({ ...app, harnesses: [{ ...entry, harness: "nope" }] })).toThrow();
});

test("updateState rejects duplicate harness entries and bounds their number", () => {
  const app = { canUpdate: true, version: "1.0.0", status: "idle", availableVersion: null, waitingSessions: 0, error: null, checkedAt: null };
  const entry = (harness: string) => ({
    harness,
    name: "Claude Code",
    current: "1.0.0",
    latest: "1.1.0",
    canUpdate: true,
    selfUpdates: false,
    status: "ready",
    waitingSessions: 0,
    error: null,
    checkedAt: null,
  });
  // Two entries for the same harness are refused.
  expect(() => updateState({ ...app, harnesses: [entry("claude"), entry("claude")] })).toThrow("duplicate harness update entry");
  // More than sixteen entries are refused, and the bound is checked before duplicates.
  const many = Array.from({ length: 17 }, () => entry("claude"));
  expect(() => updateState({ ...app, harnesses: many })).toThrow("too many harness update entries");
});

test("a server is told by a field of its own, beside a kind that hosts up to beta.13 can read", () => {
  const peer = { hostId: "b", hostName: "B", address: "http://b", machine: "desktop" };
  const from = { protocolVersion: 2, fromEnvironmentId: "a", fromHostName: "A", fromMachine: "laptop" };
  expect(decodeSync({ ...from, fromServer: true, peers: [{ ...peer, server: true }] })).toMatchObject({
    fromMachine: "server",
    peers: [{ machine: "server" }],
  });
  expect(decodeSync({ ...from, peers: [{ ...peer, server: false }] })).toMatchObject({ fromMachine: "laptop", peers: [{ machine: "desktop" }] });
  expect(describedMachine({ machine: "desktop", capabilities: ["peers", "headless"] })).toBe("server");
  expect(describedMachine({ machine: "laptop", capabilities: ["peers"] })).toBe("laptop");
  expect(describedMachine({ machine: "laptop" })).toBe("laptop");
});

test("an id longer than any real one is refused", () => {
  const sync = (id: string) => decodeSync({ protocolVersion: 2, fromEnvironmentId: id, fromHostName: "A" });
  expect(sync("a".repeat(128)).fromEnvironmentId).toHaveLength(128);
  expect(() => sync("a".repeat(129))).toThrow("too long");
});
