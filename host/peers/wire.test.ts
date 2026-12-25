import { expect, test } from "vite-plus/test";

import { decodeSync, newer, clampTimestamp } from "./wire.ts";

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
