import { afterEach, expect, test } from "vite-plus/test";

import { closeTestHosts, testHost } from "../test-host.ts";
import { createNetwork } from "./network.ts";

afterEach(closeTestHosts);

const setup = async (environmentId = "A") => {
  const h = await testHost();
  let clock = 1_000_000;
  return { h, tick: (ms: number) => void (clock += ms), network: createNetwork({ db: h.host.db, environmentId, now: () => clock }) };
};

test("a host without an entry is a full member", async () => {
  const { network } = await setup();
  expect([network.own(), network.accessOf("B"), network.trusts("B")]).toEqual(["full", "full", true]);
});

test("a removed or controlled computer is not trusted, and joining by a code lets it back", async () => {
  const { network, tick } = await setup();
  network.join("host", "B", "beta", "controlled", "phone");
  expect(network.trusts("B")).toBe(false);
  network.setAccess("B", "beta", "full");
  expect(network.trusts("B")).toBe(true);
  tick(5);
  expect(network.remove("host", "B", "beta")).toMatchObject({ removed: true, revokedAt: 1_000_005 });
  expect(network.trusts("B")).toBe(false);
  tick(5);
  // What it was given before the removal stays void.
  expect(network.join("host", "B", "beta", "full", null)).toMatchObject({ removed: false, revokedAt: 1_000_005 });
  expect(network.trusts("B")).toBe(true);
});

test("the last change wins on every member, in either order", async () => {
  const [a, b] = [await setup("A"), await setup("B")];
  const joined = a.network.join("host", "X", "x", "full", null);
  a.tick(10);
  const removed = a.network.remove("host", "X", "x");
  expect(b.network.merge([removed], "A").changed).toHaveLength(1);
  expect(b.network.merge([joined], "A").changed).toEqual([]);
  expect(b.network.isRemoved("host", "X")).toBe(true);
});

test("a member can step down or leave, never raise itself or let itself back in", async () => {
  const { network } = await setup();
  const later = (over: object) => ({ kind: "host" as const, id: "X", name: "x", access: "full" as const, removed: false, joinedAt: 1, addedBy: null, revokedAt: null, updatedAt: 1_000_900, origin: "X", ...over });
  network.setAccess("X", "x", "controlled");
  expect(network.merge([later({})], "X").changed).toEqual([]);
  expect(network.accessOf("X")).toBe("controlled");
  network.setAccess("X", "x", "full");
  expect(network.merge([later({ access: "controlled" })], "X").changed).toHaveLength(1);
  network.remove("host", "X", "x");
  expect(network.merge([later({ access: "controlled", updatedAt: 1_100_000 })], "X").changed).toEqual([]);
  expect(network.isRemoved("host", "X")).toBe(true);
  // Another member may, after a new code.
  expect(network.merge([later({ updatedAt: 1_100_000, origin: "C" })], "C").changed).toHaveLength(1);
});

test("a void token stays void whichever entry wins, and never beyond this clock", async () => {
  const { network } = await setup();
  const newest = network.join("client", "phone", "Phone", "full", null);
  const { joined } = network.merge([{ ...newest, updatedAt: 5, removed: true, revokedAt: 9_999_999 }], "B");
  expect(joined).toEqual([]);
  expect(network.get("client", "phone")).toMatchObject({ removed: false, revokedAt: 9_999_999 });
  expect(network.voidedAt("client", "phone")).toBe(1_000_000);
});

test("a removal by a computer whose clock is ahead is taken once, and a new pairing outlives it", async () => {
  const [ahead, b] = [await setup("A"), await setup("B")];
  ahead.tick(600_000);
  const removal = ahead.network.remove("client", "phone", "Phone");
  expect(b.network.merge([removal], "A").changed).toHaveLength(1);
  expect(b.network.voidedAt("client", "phone")).toBe(1_000_000);
  b.tick(1_000);
  // Heard again with every sync: no news to pass on, and nothing more is void.
  expect(b.network.merge([removal], "A").changed).toEqual([]);
  const joined = b.network.join("client", "phone", "Phone", "full", null);
  b.tick(1_000);
  expect(b.network.merge([removal], "A").changed).toEqual([]);
  expect(b.network.isRemoved("client", "phone")).toBe(false);
  expect(b.network.voidedAt("client", "phone")).toBe(1_000_000);
  // It also wins on the computer that is ahead.
  ahead.tick(5_000);
  expect(ahead.network.merge([joined], "B").changed).toHaveLength(1);
  // The new entry carries the old revocation along, which voids nothing given there since.
  expect(ahead.network.voidedAt("client", "phone")).toBe(1_600_000);
  expect(ahead.network.isRemoved("client", "phone")).toBe(false);
});

test("a removal by a computer whose clock is behind still voids what was given here", async () => {
  const [behind, b] = [await setup("A"), await setup("B")];
  b.tick(600_000);
  b.network.merge([behind.network.remove("host", "X", "x")], "A");
  expect(b.network.voidedAt("host", "X")).toBe(1_600_000);
});

test("a computer removed while this one was off cannot say it is still in", async () => {
  const { network } = await setup("C");
  network.merge([{ kind: "host", id: "X", name: "x", access: "full", removed: false, joinedAt: 1, addedBy: null, revokedAt: null, updatedAt: 10, origin: "A" }], "A");
  const claim = { ...network.get("host", "X")!, updatedAt: 1_000_000 + 23 * 3_600_000, origin: "X" };
  expect(network.merge([claim], "X").changed).toEqual([]);
  expect(network.merge([{ ...claim, origin: "A" }], "X").changed).toEqual([]);
  expect(network.get("host", "X")?.updatedAt).toBe(10);
});

test("a removal past the furthest stamp is taken by a computer whose clock is behind", async () => {
  const [a, b] = [await setup("A"), await setup("B")];
  a.tick(300_000);
  const furthest = { kind: "host" as const, id: "X", name: "x", access: "full" as const, removed: false, joinedAt: 1, addedBy: null, revokedAt: null, updatedAt: 1_300_000 + 24 * 3_600_000, origin: "Y" };
  expect(a.network.merge([furthest], "Y").changed).toHaveLength(1);
  expect(b.network.merge([a.network.remove("host", "X", "x")], "A").changed).toHaveLength(1);
  expect(b.network.isRemoved("host", "X")).toBe(true);
});

test("a computer let in again no longer hears a removal from before", async () => {
  const { network } = await setup("X");
  const removal = { kind: "host" as const, id: "X", name: "x", access: "full" as const, removed: true, joinedAt: 1, addedBy: null, revokedAt: 2_000_000, updatedAt: 2_000_000, origin: "B" };
  network.readmit("x", 2_000_001);
  expect(network.merge([removal], "B").changed).toEqual([]);
  expect(network.isRemoved("host", "X")).toBe(false);
  expect(network.merge([{ ...removal, updatedAt: 2_000_002 }], "B").changed).toHaveLength(1);
});

test("a stamp from the far future is not taken, so it can never lock an entry", async () => {
  const { network } = await setup();
  const planted = { kind: "host" as const, id: "X", name: "x", access: "full" as const, removed: false, joinedAt: 1, addedBy: null, revokedAt: null, updatedAt: Number.MAX_SAFE_INTEGER, origin: "X" };
  expect(network.merge([planted], "X").changed).toEqual([]);
  expect(network.setAccess("X", "x", "controlled").updatedAt).toBe(1_000_000);
});
