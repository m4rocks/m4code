import { expect, test } from "vite-plus/test";

import { decodeSync, newer, clampTimestamp, updateState } from "./wire.ts";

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
