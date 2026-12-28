import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vite-plus/test";

import type { PeerSummary } from "@/protocol/PeerSummary";

import { closeTestHosts, testHost } from "../test-host.ts";
import { descriptorOf, type PeerCalls } from "./host-methods.ts";

afterEach(closeTestHosts);

const summary: PeerSummary = {
  hostId: "peer",
  hostName: "Peer",
  address: "http://100.64.0.1:8734",
  linked: true,
  reachable: true,
  lastReachedAt: null,
  lastError: null,
  viaHostId: null,
  machine: null,
  clients: [],
  threads: [],
};

const peerCalls = (overrides: Partial<PeerCalls> = {}): PeerCalls => ({
  list: () => [],
  access: () => "full",
  link: () => Effect.succeed(summary),
  unlink: () => Effect.void,
  setAccess: () => Effect.void,
  clientJoined: () => undefined,
  clientRemoved: () => false,
  removeClient: () => undefined,
  sync: Effect.void,
  invite: () => Effect.die("not in tests"),
  shares: () => false,
  updatePeer: () => Effect.die("not in tests"),
  ...overrides,
});

describe("host methods", () => {
  it("signs out a removed phone that comes with a code it got from another computer", async () => {
    const h = await testHost({ needs: { peers: peerCalls({ clientRemoved: (id) => id === "phone" }) } });
    const hello = (deviceId: string) =>
      h.call(h.client(["read"], deviceId), "host.hello", { protocolVersion: 2, clientId: "phone" });
    const invited = h.host.auth.redeem(h.host.auth.openInvite(null)!.code, "phone", null) as { deviceId: string; token: string };
    expect(await hello(invited.deviceId)).toMatchObject({ code: "unauthorized" });
    expect(h.host.auth.check(invited.token)).toBeNull();
    // With a code the user read, it is back.
    const manual = h.host.auth.redeem(h.host.auth.openPairing().code, "phone", null) as { deviceId: string; token: string };
    await hello(manual.deviceId);
    expect(h.host.auth.check(manual.token)).not.toBeNull();
  });

  it("says this host's access and is headless only when it has no window", async () => {
    const plain = await testHost();
    const plainHello = (await plain.call(plain.client(), "host.hello", { protocolVersion: 2 })) as {
      access: string;
      host: { capabilities: string[] };
    };
    expect(plainHello.access).toBe("full");
    expect(plainHello.host.capabilities).not.toContain("headless");
    expect(descriptorOf(plain.host).capabilities).not.toContain("headless");
    expect(descriptorOf(plain.host, true).capabilities).toContain("headless");

    const headless = await testHost({ needs: { peers: peerCalls({ access: () => "controlled" }), headless: true } });
    const hello = (await headless.call(headless.client(), "host.hello", { protocolVersion: 2 })) as {
      access: string;
      host: { capabilities: string[] };
    };
    expect(hello.access).toBe("controlled");
    expect(hello.host.capabilities).toContain("headless");
  });

  it("tells the network once when a device from a manual code first names itself", async () => {
    const h = await testHost();
    const redeemed = h.host.auth.redeem(h.host.auth.openPairing().code, "phone", null);
    if (!("token" in redeemed) || redeemed.deviceId === null) throw new Error("not paired");
    const phone = h.client(["read"], redeemed.deviceId);
    await h.call(phone, "host.hello", { protocolVersion: 2, clientId: "client-1", deviceName: "Safari" });
    expect(h.asked.filter((words) => words.startsWith("client joined"))).toEqual(["client joined client-1 Safari"]);
    await h.call(phone, "host.hello", { protocolVersion: 2, clientId: "client-1", deviceName: "Safari" });
    expect(h.asked.filter((words) => words.startsWith("client joined"))).toHaveLength(1);

    const invited = h.host.auth.redeem(h.host.auth.openInvite(null)!.code, "desk", null);
    if (!("token" in invited) || invited.deviceId === null) throw new Error("not paired");
    const desk = h.client(["read"], invited.deviceId);
    await h.call(desk, "host.hello", { protocolVersion: 2, clientId: "client-2", deviceName: "Desk" });
    expect(h.asked.filter((words) => words.startsWith("client joined"))).toHaveLength(1);
  });
});

describe("device methods", () => {
  it("opens full and controlled codes, and a controlled computer cannot open a controlled one", async () => {
    const h = await testHost();
    const full = (await h.call(h.client(), "devices.pair", {})) as { code: string; expiresAt: number; url: string };
    expect(h.host.auth.redeem(full.code, "phone", null)).toMatchObject({ access: "full" });
    const controlled = (await h.call(h.client(), "devices.pair", { access: "controlled" })) as { code: string };
    expect(h.host.auth.redeem(controlled.code, "laptop", null, { peer: true })).toMatchObject({ access: "controlled" });
    expect(await h.call(h.client(), "devices.pair", { access: "bogus" })).toMatchObject({ code: "bad_request" });

    const limited = await testHost({ needs: { peers: peerCalls({ access: () => "controlled" }) } });
    expect(await limited.call(limited.client(), "devices.pair", { access: "controlled" })).toMatchObject({
      code: "forbidden",
      message: "This computer is Controlled only.",
    });
    const stillFull = (await limited.call(limited.client(), "devices.pair", {})) as { code: string };
    expect(limited.host.auth.redeem(stillFull.code, "phone", null)).toMatchObject({ access: "full" });
  });

  it("revokes a client on this host only, or on the network when another client or computer is removed", async () => {
    const h = await testHost();
    h.host.db.addDevice("d1", "Phone One", "hash-1", ["read"], null);
    h.host.db.setDeviceClient("d1", "mobile", "client-1");
    const self = h.client(["read", "orchestrate"], "d1");
    expect(await h.call(self, "devices.revoke", { id: "d1" })).toBeNull();
    expect(h.asked.filter((words) => words.startsWith("remove client"))).toEqual([]);
    expect(h.host.db.devices()).toEqual([]);

    h.host.db.addDevice("d2", "Phone Two", "hash-2", ["read"], null);
    h.host.db.setDeviceClient("d2", "mobile", "client-2");
    expect(await h.call(h.client(), "devices.revoke", { id: "d2" })).toBeNull();
    expect(h.asked.filter((words) => words.startsWith("remove client"))).toEqual(["remove client client-2 Phone Two"]);

    h.host.db.addDevice("d3", "Peer phone", "hash-3", ["read"], null);
    h.host.db.setDeviceClient("d3", "mobile", "client-3");
    h.host.db.setDeviceHost("d3", "host-a");
    expect(await h.call(h.client(), "devices.revoke", { id: "d3" })).toBeNull();
    expect(h.asked.filter((words) => words.startsWith("remove client"))).toEqual(["remove client client-2 Phone Two"]);
    expect(h.host.db.devices()).toEqual([]);
  });
});

describe("peer methods", () => {
  it("passes the access level to link and setAccess, defaulting link to full", async () => {
    const calls: unknown[] = [];
    const h = await testHost({
      needs: {
        peers: peerCalls({
          link: (address, code, access) =>
            Effect.sync(() => {
              calls.push({ method: "link", address, code, access });
              return summary;
            }),
          setAccess: (hostId, access) =>
            Effect.sync(() => {
              calls.push({ method: "setAccess", hostId, access });
            }),
        }),
      },
    });
    expect(await h.call(h.client(), "peers.link", { address: "http://100.64.0.1:8734", code: "123456" })).toEqual(summary);
    expect(await h.call(h.client(), "peers.link", { address: "http://100.64.0.1:8734", code: "123456", access: "controlled" })).toEqual(
      summary,
    );
    expect(await h.call(h.client(), "peers.link", { address: "http://100.64.0.1:8734", code: "123456", access: "bogus" })).toMatchObject({
      code: "bad_request",
    });
    expect(await h.call(h.client(), "peers.setAccess", { hostId: "peer", access: "controlled" })).toBeNull();
    expect(await h.call(h.client(), "peers.setAccess", { hostId: "peer" })).toMatchObject({ code: "bad_request" });
    expect(calls).toEqual([
      { method: "link", address: "http://100.64.0.1:8734", code: "123456", access: "full" },
      { method: "link", address: "http://100.64.0.1:8734", code: "123456", access: "controlled" },
      { method: "setAccess", hostId: "peer", access: "controlled" },
    ]);
  });
});
