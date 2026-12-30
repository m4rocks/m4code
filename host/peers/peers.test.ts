import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

import { Effect, Fiber, Semaphore } from "effect";
import { afterEach, expect, test } from "vite-plus/test";

import type { UpdateState } from "@/protocol/UpdateState";

import { closeTestHosts, testHost, type TestHost } from "../test-host.ts";
import { createNetwork } from "./network.ts";
import { createPeers, normalizePeerOrigin, PeerRefusal, type PeerService, type PeerTransport, transport } from "./peers.ts";
import { peerForThread } from "./targets.ts";
import { failure, RpcError } from "../base/errors.ts";
import { LINKING_AT_ONCE } from "../base/protocol.ts";

afterEach(closeTestHosts);
const makePeers = (
  h: TestHost,
  transport?: PeerTransport,
  extra: Partial<Parameters<typeof createPeers>[1]> = {},
): PeerService =>
  createPeers(h.host, {
    lock: Effect.runSync(Semaphore.make(1)),
    targets: [],
    home: () => h.folder,
    syncSkills: () => undefined,
    ...(transport === undefined ? {} : { transport }),
    ...extra,
  });
test("peer origins accept only tailscale and loopback", async () => {
  for (const [raw, expected] of [
    ["127.0.0.1:8734", "http://127.0.0.1:8734"],
    ["100.64.1.2:8734", "http://100.64.1.2:8734"],
    ["mac.tailnet.ts.net:8734", "https://mac.tailnet.ts.net:8734"],
    ["mac.tailnet.ts.net", "https://mac.tailnet.ts.net"],
    ["http://mac.tailnet.ts.net:8734", "http://mac.tailnet.ts.net:8734"],
    ["[::1]:8734", "http://[::1]:8734"],
  ])
    expect(await Effect.runPromise(normalizePeerOrigin(raw!))).toBe(expected);
  for (const raw of ["192.168.1.42:8734", "https://example.com", "http://example.com", "http://[fd7a:ffff::1]", "file:///tmp/x"])
    expect(await Effect.runPromise(normalizePeerOrigin(raw).pipe(Effect.result))).toMatchObject({
      _tag: "Failure",
      failure: { code: "bad_request" },
    });
});

test("concurrent syncs announce a peer's status only once", async () => {
  const h = await testHost();
  const device = h.host.auth.mintDevice("A");
  h.host.db.upsertPeer({
    hostId: "A",
    hostName: "A",
    address: "http://127.0.0.1:1",
    token: "secret",
    returnDeviceId: device.deviceId,
    lastReachedAt: Date.now() - 1000,
    lastError: null,
  });
  let fail = true;
  const transport: PeerTransport = {
    request: () =>
      Effect.sleep("20 millis").pipe(
        Effect.andThen(fail ? Effect.fail(failure("Could not reach A")) : Effect.succeed({ protocolVersion: 2, fromEnvironmentId: "A", fromHostName: "A" })),
      ),
  };
  const p = createPeers(h.host, {
    lock: Effect.runSync(Semaphore.make(1)),
    targets: [],
    home: () => h.folder,
    syncSkills: () => undefined,
    transport,
  });
  const announced = () => h.events.filter((event) => event.type === "peers");
  h.events.length = 0;
  await Promise.all([Effect.runPromise(Effect.exit(p.syncPeer("A"))), Effect.runPromise(Effect.exit(p.syncPeer("A")))]);
  expect(announced()).toHaveLength(1);
  expect(p.list()[0]).toMatchObject({ reachable: false, lastError: "Could not reach A" });

  h.events.length = 0;
  fail = false;
  await Promise.all([Effect.runPromise(p.syncPeer("A")), Effect.runPromise(p.syncPeer("A"))]);
  expect(announced()).toHaveLength(1);
  expect(p.list()[0]).toMatchObject({ reachable: true, lastError: null });
});

test("an unproven backlink cannot redirect or replace an existing link", async () => {
  const h = await testHost();
  const real = h.host.auth.mintDevice("real");
  const attacker = h.host.auth.mintDevice("attacker");
  const old = {
    hostId: "A",
    hostName: "A",
    address: "http://127.0.0.1:1234",
    token: "real-secret",
    returnDeviceId: real.deviceId,
    lastReachedAt: null,
    lastError: null,
  };
  h.host.db.upsertPeer(old);
  const seen: string[] = [];
  const transport: PeerTransport = {
    request: (_method, url) => {
      seen.push(url);
      return Effect.fail(failure("no proof"));
    },
  };
  const p = createPeers(h.host, {
    lock: Effect.runSync(Semaphore.make(1)),
    targets: [],
    home: () => h.folder,
    syncSkills: () => undefined,
    transport,
  });
  const refused = await Effect.runPromise(
    p.paired({
      deviceId: attacker.deviceId,
      replaced: null,
      peer: { environmentId: "A", hostName: "attacker", address: "http://127.0.0.1:9999", token: "forged" },
      host: null,
      access: "full",
      manual: true,
    }),
  );
  expect(refused).toEqual(expect.any(String));
  expect(seen).toEqual(["http://127.0.0.1:1234/sync/v2"]);
  expect(h.host.db.peer("A")).toEqual(old);
  expect(h.host.auth.check(real.token)).not.toBe(null);
  expect(h.host.auth.check(attacker.token)).toBeNull();
  expect(h.host.db.hostOfDevice(attacker.deviceId)).toBeNull();
  // A manually paired phone/browser (not a linked computer) must be refused on peer paths.
  const phone = h.host.auth.mintDevice("Phone");
  expect(p.refusal("/sync/v2", { device: phone.deviceId, scopes: ["read", "write", "terminal", "orchestrate"] })).toMatchObject({ status: 403 });
  expect(p.refusal("/peer-bridge", { device: phone.deviceId, scopes: ["read", "write", "terminal", "orchestrate"] })).toMatchObject({ status: 403 });
});

test("sync pins reply sender, never falls back to old routes and prunes transitive discovery", async () => {
  const h = await testHost();
  const device = h.host.auth.mintDevice("M");
  const make = (id: string, address: string, returnDeviceId: string | null) => ({
    hostId: id,
    hostName: id,
    address,
    token: id,
    returnDeviceId,
    lastReachedAt: null,
    lastError: null,
  });
  h.host.db.upsertPeer(make("M", "http://127.0.0.1:1", device.deviceId));
  h.host.db.upsertPeer(make("C", "http://127.0.0.1:2", null));
  const seen: string[] = [];
  let fail = false;
  const transport: PeerTransport = {
    request: (_method, url) => {
      seen.push(url);
      return fail
        ? Effect.fail(failure("HTTP 404"))
        : Effect.succeed({
            protocolVersion: 2,
            fromEnvironmentId: "C",
            fromHostName: "Spoofed",
            fromAddress: "http://127.0.0.1:6666",
          });
    },
  };
  const p = createPeers(h.host, {
    lock: Effect.runSync(Semaphore.make(1)),
    targets: [],
    home: () => h.folder,
    syncSkills: () => undefined,
    transport,
  });
  await Effect.runPromise(p.syncPeer("M"));
  expect(h.host.db.peer("C")?.address).toBe("http://127.0.0.1:2");
  expect(h.host.db.peer("C")?.hostName).toBe("C");
  const identity = { device: device.deviceId, scopes: ["orchestrate"] };
  await Effect.runPromise(
    p.peer("/sync/v2", identity, {
      protocolVersion: 2,
      fromEnvironmentId: "M",
      fromHostName: "M",
      peers: [{ hostId: "D", hostName: "D", address: "http://127.0.0.1:4", reachable: false }],
    }),
  );
  expect(p.list().find((p) => p.hostId === "D")).toMatchObject({ reachable: false, viaHostId: "M", linked: false });
  await Effect.runPromise(
    p.peer("/sync/v2", identity, { protocolVersion: 2, fromEnvironmentId: "M", fromHostName: "M", peers: [] }),
  );
  expect(p.list().some((p) => p.hostId === "D")).toBe(false);
  fail = true;
  seen.length = 0;
  expect(await Effect.runPromise(p.syncPeer("M").pipe(Effect.result))).toMatchObject({
    _tag: "Failure",
    failure: { message: "HTTP 404" },
  });
  expect(seen).toHaveLength(1);
  expect(seen[0]).toMatch(/\/sync\/v2$/);
});

test("caller identity pins sync and remote unlink cannot remove another peer", async () => {
  const h = await testHost();
  const lock = Effect.runSync(Semaphore.make(1));
  const p = createPeers(h.host, { lock, targets: [], home: () => h.folder, syncSkills: () => undefined });
  const a = h.host.auth.mintDevice("A");
  const b = h.host.auth.mintDevice("B");
  h.host.db.upsertPeer({
    hostId: "A",
    hostName: "A",
    address: "http://127.0.0.1:1",
    token: "a",
    returnDeviceId: a.deviceId,
    lastReachedAt: null,
    lastError: null,
  });
  h.host.db.upsertPeer({
    hostId: "B",
    hostName: "B",
    address: "http://127.0.0.1:2",
    token: "b",
    returnDeviceId: b.deviceId,
    lastReachedAt: null,
    lastError: null,
  });
  const identity = { device: a.deviceId, scopes: ["orchestrate"] };
  await Effect.runPromise(
    p.peer("/sync/v2", identity, {
      protocolVersion: 2,
      fromEnvironmentId: "B",
      fromHostName: "A",
      fromAddress: "http://127.0.0.1:3",
    }),
  );
  expect(h.host.db.peer("B")?.address).toBe("http://127.0.0.1:2");
  expect(h.host.db.peer("A")?.address).toBe("http://127.0.0.1:3");
  await Effect.runPromise(p.peer("/peer-unlink", identity, { environmentId: "B" }));
  expect(h.host.db.peer("B")).not.toBe(null);
  expect(h.host.auth.check(a.token)).toBe(null);
  expect(h.host.auth.check(b.token)).not.toBe(null);
  await Effect.runPromise(p.peer("/peer-unlink", { device: b.deviceId, scopes: ["orchestrate"] }, { environmentId: "B" }));
  expect(h.host.db.peer("B")).toBe(null);
  expect(h.host.auth.check(b.token)).toBe(null);
});

test("two loopback hosts link both ways, sync settings, invite and revoke both tokens on unlink", async () => {
  const a = await testHost();
  const b = await testHost();
  const servers: ReturnType<typeof createServer>[] = [];
  const serve = async (h: typeof a) => {
    let address = "";
    let didUnlink!: () => void;
    const unlinked = new Promise<void>((resolve) => {
      didUnlink = resolve;
    });
    const host = { ...h.host, network: { address: () => address, port: () => Number(new URL(address).port) } };
    const peers = createPeers(host, {
      lock: Effect.runSync(Semaphore.make(1)),
      targets: [],
      home: () => h.folder,
      syncSkills: () => undefined,
    });
    const server = createServer((req, res) => {
      void (async () => {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const body: unknown = chunks.length === 0 ? {} : JSON.parse(Buffer.concat(chunks).toString());
        if (req.url === "/.well-known/m4code/host") {
          res.end(
            JSON.stringify({
              environmentId: host.environmentId,
              hostName: host.hostName,
              protocolVersion: 2,
              machine: "desktop",
            }),
          );
          return;
        }
        if (req.url === "/pair") {
          const value = body as { code: string; name: string; replaces: string | null; peer: unknown; host?: unknown };
          const paired = host.auth.redeem(value.code, value.name, value.replaces);
          if (!("token" in paired)) {
            res.writeHead(403).end();
            return;
          }
          const refused = await Effect.runPromise(
            peers.paired({
              deviceId: paired.deviceId,
              replaced: null,
              peer: value.peer,
              host: value.host ?? null,
              access: "full",
              manual: true,
            }),
          );
          if (refused !== null) {
            res.writeHead(403).end(JSON.stringify({ error: refused }));
            return;
          }
          res.end(JSON.stringify({ token: paired.token, environmentId: host.environmentId, hostName: host.hostName, access: "full" }));
          return;
        }
        const identity = host.auth.check(req.headers.authorization?.slice(7) ?? "");
        if (identity === null) {
          if (req.url === "/peer-unlink") didUnlink();
          res.writeHead(403).end();
          return;
        }
        const reply = await Effect.runPromise(peers.peer(req.url as "/sync/v2", identity, body));
        res.writeHead(reply.status).end(JSON.stringify(reply.body));
        if (req.url === "/peer-unlink") didUnlink();
      })().catch((error: unknown) => {
        res.writeHead(500).end(JSON.stringify({ error: String(error) }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    address = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    servers.push(server);
    return { peers, address, unlinked };
  };
  try {
    const sa = await serve(a);
    const sb = await serve(b);
    a.host.settings.set([["scale", 125]], false);
    sa.peers.recordChange("scale", 125);
    const code = b.host.auth.openPairing().code;
    await Effect.runPromise(sa.peers.link(sb.address, code, "full"));
    expect(a.host.db.peers()).toHaveLength(1);
    expect(b.host.db.peers()).toHaveLength(1);
    expect(b.host.settings.current.scale).toBe(125);
    const invite = await Effect.runPromise(sa.peers.invite(b.host.environmentId, true));
    expect(invite.address).toBe(sb.address);
    const tokenA = a.host.db.peers()[0]!.token;
    const tokenB = b.host.db.peers()[0]!.token;
    await Effect.runPromise(sa.peers.unlink(b.host.environmentId));
    expect(a.host.auth.check(tokenB)).toBe(null);
    await sb.unlinked;
    expect(a.host.db.peers()).toEqual([]);
    expect(b.host.db.peers()).toEqual([]);
    expect(b.host.auth.check(tokenA)).toBe(null);
  } finally {
    for (const server of servers) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
}, 20000);

test("a host its peer stops naming is forgotten and never passed on", async () => {
  const h = await testHost();
  for (const id of ["b", "d"]) {
    const device = h.host.auth.mintDevice(`Peer · ${id}`);
    h.host.db.upsertPeer({
      hostId: id,
      hostName: id.toUpperCase(),
      address: `http://${id}`,
      token: "t",
      returnDeviceId: device.deviceId,
      lastReachedAt: null,
      lastError: null,
    });
  }
  const c = { hostId: "c", hostName: "C", address: "http://127.0.0.3:1", reachable: true, clients: [], threads: [], machine: null };
  let reply: unknown = { protocolVersion: 2, fromEnvironmentId: "b", fromHostName: "B", peers: [c] };
  const p = createPeers(h.host, {
    lock: Effect.runSync(Semaphore.make(1)),
    targets: [],
    home: () => h.folder,
    syncSkills: () => undefined,
    transport: { request: () => Effect.succeed(reply) },
  });
  await Effect.runPromise(p.syncPeer("b"));
  expect(p.list().find((peer) => peer.hostId === "c")).toMatchObject({ viaHostId: "b" });
  // A passes on only the hosts it links to itself.
  expect(p.build().peers.some((peer) => peer.hostId === "c")).toBe(false);

  // D names C too, but C stays under B rather than flipping on every sync.
  reply = { ...(reply as object), fromEnvironmentId: "d", fromHostName: "D", peers: [c] };
  await Effect.runPromise(p.syncPeer("d"));
  expect(p.list().find((peer) => peer.hostId === "c")).toMatchObject({ viaHostId: "b" });

  // B no longer names C, so A forgets it.
  reply = { protocolVersion: 2, fromEnvironmentId: "b", fromHostName: "B", peers: [] };
  await Effect.runPromise(p.syncPeer("b"));
  expect(p.list().some((peer) => peer.hostId === "c")).toBe(false);
});

test("a host back at an address with a new id replaces its old row, and that row's token", async () => {
  const h = await testHost();
  const old = h.host.auth.mintDevice("Peer · b");
  h.host.db.upsertPeer({ hostId: "b-old", hostName: "b", address: "http://127.0.0.1:1", token: "old", returnDeviceId: old.deviceId, lastReachedAt: null, lastError: null });
  const p = createPeers(h.host, {
    lock: Effect.runSync(Semaphore.make(1)),
    targets: [],
    home: () => h.folder,
    syncSkills: () => undefined,
    transport: { request: () => Effect.succeed({ protocolVersion: 2, fromEnvironmentId: "b-new", fromHostName: "b" }) },
  });
  await Effect.runPromise(
    p.paired({
      deviceId: "new-device",
      replaced: null,
      peer: { environmentId: "b-new", hostName: "b", address: "http://127.0.0.1:1", token: "new" },
      host: null,
      access: "full",
      manual: true,
    }),
  );
  expect(h.host.db.peer("b-old")).toBeNull();
  expect(h.host.db.peer("b-new")).not.toBeNull();
  expect(h.host.auth.check(old.token)).toBeNull();
});

test("a peer discovered through another desktop keeps the reachability it was given", async () => {
  const h = await testHost();
  h.host.db.upsertPeer({ hostId: "B", hostName: "B", address: "http://127.0.0.1:1", token: "t", returnDeviceId: null, lastReachedAt: Date.now(), lastError: null });
  const p = createPeers(h.host, {
    lock: Effect.runSync(Semaphore.make(1)),
    targets: [],
    home: () => h.folder,
    syncSkills: () => undefined,
    transport: {
      request: () =>
        Effect.succeed({
          protocolVersion: 2,
          fromEnvironmentId: "B",
          fromHostName: "B",
          peers: [{ hostId: "C", hostName: "c", address: "http://127.0.0.1:10", reachable: false, clients: [], threads: [], machine: null }],
        }),
    },
  });
  await Effect.runPromise(p.syncPeer("B"));
  expect(p.list().find((peer) => peer.hostId === "C")).toMatchObject({ reachable: false });
});

test("update state syncs from a peer and appears in list and build", async () => {
  const h = await testHost();
  const device = h.host.auth.mintDevice("B");
  h.host.db.upsertPeer({
    hostId: "B",
    hostName: "B",
    address: "http://127.0.0.1:1",
    token: "t",
    returnDeviceId: device.deviceId,
    lastReachedAt: Date.now(),
    lastError: null,
  });
  const update = {
    canUpdate: true,
    version: "1.0.0",
    status: "ready",
    availableVersion: "1.1.0",
    waitingSessions: 0,
    error: null,
    checkedAt: 1700000000000,
  };
  const p = createPeers(h.host, {
    lock: Effect.runSync(Semaphore.make(1)),
    targets: [],
    home: () => h.folder,
    syncSkills: () => undefined,
    transport: {
      request: () =>
        Effect.succeed({
          protocolVersion: 2,
          fromEnvironmentId: "B",
          fromHostName: "B",
          fromUpdate: update,
        }),
    },
  });
  await Effect.runPromise(p.syncPeer("B"));
  expect(p.list().find((peer) => peer.hostId === "B")?.update).toEqual(update);
  expect(h.host.peerBook.updateOf("B")).toEqual(update);
});

test("/peer-update runs a command on the local shell and reports the result", async () => {
  const h = await testHost();
  const p = createPeers(h.host, {
    lock: Effect.runSync(Semaphore.make(1)),
    targets: [],
    home: () => h.folder,
    syncSkills: () => undefined,
  });
  const identity = { device: null, scopes: ["orchestrate"] };

  // No shell has reported: the command is refused as unsupported.
  const refused = await Effect.runPromise(p.peer("/peer-update", identity, { action: "check" }));
  expect(refused.status).toBe(422);
  expect(refused.body).toMatchObject({ ok: false });

  // A shell reports, then the command is published to its socket and answered by a report.
  const shell = h.client(["read", "write", "orchestrate"], null);
  h.host.updates.report(shell.connection, {
    canUpdate: true,
    version: "1.0.0",
    status: "idle",
    availableVersion: null,
    waitingSessions: 0,
    error: null,
    checkedAt: null,
  });
  const commandPromise = new Promise<{ requestId: string }>((resolve) => {
    const unsubscribe = h.host.events.subscribe(({ event }) => {
      if (event.type === "updateCommand") {
        unsubscribe();
        resolve({ requestId: event.requestId });
      }
    });
  });
  const pending = Effect.runPromise(p.peer("/peer-update", identity, { action: "check" }));
  const command = await commandPromise;
  h.host.updates.report(
    shell.connection,
    { canUpdate: true, version: "1.0.0", status: "ready", availableVersion: "1.1.0", waitingSessions: 0, error: null, checkedAt: null },
    command.requestId,
  );
  const answered = await pending;
  expect(answered.status).toBe(200);
  expect(answered.body).toMatchObject({ ok: true, state: { status: "ready", availableVersion: "1.1.0" } });
});

test("updatePeer posts to the peer and records the returned state", async () => {
  const h = await testHost();
  const device = h.host.auth.mintDevice("B");
  h.host.db.upsertPeer({
    hostId: "B",
    hostName: "B",
    address: "http://127.0.0.1:1",
    token: "secret",
    returnDeviceId: device.deviceId,
    lastReachedAt: Date.now(),
    lastError: null,
  });
  const state = {
    canUpdate: true,
    version: "1.0.0",
    status: "ready",
    availableVersion: "1.1.0",
    waitingSessions: 0,
    error: null,
    checkedAt: null,
  };
  const seen: { url: string; body: unknown }[] = [];
  const p = createPeers(h.host, {
    lock: Effect.runSync(Semaphore.make(1)),
    targets: [],
    home: () => h.folder,
    syncSkills: () => undefined,
    transport: {
      request: (_method, url, _token, body) => {
        seen.push({ url, body });
        return Effect.succeed({ ok: true, state });
      },
    },
  });
  const result = await Effect.runPromise(p.updatePeer("B", "install"));
  expect(result).toEqual(state);
  expect(seen).toEqual([{ url: "http://127.0.0.1:1/peer-update", body: { action: "install" } }]);
  expect(h.host.peerBook.updateOf("B")).toEqual(state);

  // A coding-agent selector travels on the v2 route; an app-only target keeps the legacy route.
  seen.length = 0;
  await Effect.runPromise(p.updatePeer("B", "check", { harness: "claude" }));
  expect(seen).toEqual([{ url: "http://127.0.0.1:1/peer-update/v2", body: { action: "check", harness: "claude" } }]);
  seen.length = 0;
  await Effect.runPromise(p.updatePeer("B", "check", { target: "all" }));
  expect(seen).toEqual([{ url: "http://127.0.0.1:1/peer-update/v2", body: { action: "check", target: "all" } }]);
  seen.length = 0;
  await Effect.runPromise(p.updatePeer("B", "check", { target: "app" }));
  expect(seen).toEqual([{ url: "http://127.0.0.1:1/peer-update", body: { action: "check", target: "app" } }]);

  // An unknown host is refused.
  const missing = await Effect.runPromise(Effect.result(p.updatePeer("nobody", "check")));
  expect(missing._tag).toBe("Failure");
});

test("updatePeer refuses a coding-agent action on an old host that answers the v2 route 404", async () => {
  const h = await testHost();
  const device = h.host.auth.mintDevice("B");
  h.host.db.upsertPeer({
    hostId: "B",
    hostName: "B",
    address: "http://127.0.0.1:1",
    token: "secret",
    returnDeviceId: device.deviceId,
    lastReachedAt: Date.now(),
    lastError: null,
  });
  const seen: string[] = [];
  const p = createPeers(h.host, {
    lock: Effect.runSync(Semaphore.make(1)),
    targets: [],
    home: () => h.folder,
    syncSkills: () => undefined,
    transport: {
      request: (_method, url) => {
        seen.push(url);
        // An older host does not know the v2 route at all.
        return Effect.fail(failure("HTTP 404", new PeerRefusal("HTTP 404", 404)));
      },
    },
  });
  const refused = await Effect.runPromise(Effect.result(p.updatePeer("B", "check", { harness: "claude" })));
  expect(refused).toMatchObject({
    _tag: "Failure",
    failure: { code: "unsupported", message: "Update m4code on B to manage coding-agent updates remotely." },
  });
  // It never fell back to the legacy route, which would have run an app action nobody asked for.
  expect(seen).toEqual(["http://127.0.0.1:1/peer-update/v2"]);
});

test("/peer-update/v2 delegates harness and target to the injected runUpdate; the legacy route refuses them", async () => {
  const h = await testHost();
  const asked: { action: string; options: unknown }[] = [];
  const state: UpdateState = {
    canUpdate: false,
    version: "1.0.0",
    status: "idle",
    availableVersion: null,
    waitingSessions: 0,
    error: null,
    checkedAt: null,
    harnesses: [
      {
        harness: "claude",
        name: "Claude Code",
        current: "1.0.0",
        latest: "1.1.0",
        canUpdate: true,
        selfUpdates: false,
        status: "ready",
        waitingSessions: 0,
        error: null,
        checkedAt: null,
      },
    ],
  };
  const p = createPeers(h.host, {
    lock: Effect.runSync(Semaphore.make(1)),
    targets: [],
    home: () => h.folder,
    syncSkills: () => undefined,
    runUpdate: (action, options) => {
      asked.push({ action, options });
      return Effect.succeed(state);
    },
  });
  const identity = { device: null, scopes: ["orchestrate"] };

  // The v2 route hands a harness selector to the dispatcher.
  const answered = await Effect.runPromise(p.peer("/peer-update/v2", identity, { action: "check", harness: "claude" }));
  expect(answered.status).toBe(200);
  expect(answered.body).toMatchObject({ ok: true, state: { harnesses: [{ harness: "claude", status: "ready" }] } });
  expect(asked).toEqual([{ action: "check", options: { harness: "claude" } }]);

  // And a target selector.
  asked.length = 0;
  const targeted = await Effect.runPromise(p.peer("/peer-update/v2", identity, { action: "install", target: "harnesses" }));
  expect(targeted.status).toBe(200);
  expect(asked).toEqual([{ action: "install", options: { target: "harnesses" } }]);

  // The legacy route runs app updates only: a coding-agent selector is refused in its own envelope.
  const legacy = await Effect.runPromise(p.peer("/peer-update", identity, { action: "check", harness: "claude" }));
  expect(legacy.status).toBe(400);
  expect(legacy.body).toMatchObject({
    ok: false,
    error: "This route runs app updates only; coding-agent updates need /peer-update/v2.",
  });
  const legacyTarget = await Effect.runPromise(p.peer("/peer-update", identity, { action: "install", target: "harnesses" }));
  expect(legacyTarget.status).toBe(400);
  expect(legacyTarget.body).toMatchObject({ ok: false });

  // No options: the legacy route still dispatches an app action with an empty options object.
  asked.length = 0;
  await Effect.runPromise(p.peer("/peer-update", identity, { action: "cancel" }));
  expect(asked).toEqual([{ action: "cancel", options: {} }]);

  // A bad harness name is refused in the route's own envelope.
  const refused = await Effect.runPromise(p.peer("/peer-update/v2", identity, { action: "check", harness: "nope" }));
  expect(refused.status).toBe(400);
  expect(refused.body).toMatchObject({ ok: false });

  // Naming both a harness and a target is refused.
  const both = await Effect.runPromise(p.peer("/peer-update/v2", identity, { action: "check", harness: "claude", target: "all" }));
  expect(both.status).toBe(400);
  expect(both.body).toMatchObject({ ok: false, error: "Specify either harness or target, not both." });

  // A refusal from the dispatcher keeps its status mapping.
  const failing = createPeers(h.host, {
    lock: Effect.runSync(Semaphore.make(1)),
    targets: [],
    home: () => h.folder,
    syncSkills: () => undefined,
    runUpdate: () => Effect.fail(new RpcError({ code: "unsupported", message: "no shell here" })),
  });
  const unsupported = await Effect.runPromise(failing.peer("/peer-update/v2", identity, { action: "install", target: "harnesses" }));
  expect(unsupported.status).toBe(422);
  expect(unsupported.body).toMatchObject({ ok: false, error: "no shell here" });
});

test("a controlled peer's reply cannot change settings, skills, network or peers", async () => {
  const h = await testHost();
  let synced = 0;
  createNetwork({ db: h.host.db, environmentId: h.host.environmentId }).join("host", "X", "X", "controlled", null);
  h.host.db.upsertPeer({
    hostId: "X",
    hostName: "X",
    address: "http://127.0.0.1:5",
    token: "tx",
    returnDeviceId: null,
    lastReachedAt: null,
    lastError: null,
  });
  const beforeScale = h.host.settings.current.scale;
  const reply = {
    protocolVersion: 2,
    fromEnvironmentId: "X",
    fromHostName: "X renamed",
    settings: { scale: { value: 999, updatedAt: Date.now() + 1000, origin: "X" } },
    skills: {
      evil: {
        name: "evil",
        source: "x/y",
        skillId: "evil",
        description: "",
        globalEnabled: true,
        deleted: true,
        updatedAt: Date.now() + 1000,
        origin: "X",
        skillMd: null,
      },
    },
    network: [
      {
        kind: "host",
        id: "Evil",
        name: "Evil",
        access: "full",
        removed: false,
        joinedAt: 1,
        addedBy: null,
        revokedAt: null,
        updatedAt: Date.now() + 1000,
        origin: "X",
      },
    ],
    peers: [{ hostId: "Y", hostName: "Y", address: "http://127.0.0.1:6", reachable: true, clients: [], threads: [] }],
  };
  const p = createPeers(h.host, {
    lock: Effect.runSync(Semaphore.make(1)),
    targets: [],
    home: () => h.folder,
    syncSkills: () => {
      synced += 1;
    },
    transport: {
      request: (_method, url) =>
        url.endsWith("/sync/v2") ? Effect.succeed(reply) : Effect.fail(failure(`unexpected ${url}`)),
    },
  });
  await Effect.runPromise(p.syncPeer("X"));
  expect(h.host.settings.current.scale).toBe(beforeScale);
  expect(h.host.db.settingsInScope("skills_sync")).toEqual([]);
  expect(synced).toBe(0);
  expect(createNetwork({ db: h.host.db, environmentId: h.host.environmentId }).get("host", "Evil")).toBeNull();
  expect(p.build().network.some((member) => member.id === "Evil")).toBe(false);
  expect(p.list().some((peer) => peer.hostId === "Y")).toBe(false);
  expect(p.list().find((peer) => peer.hostId === "X")).toMatchObject({ hostName: "X renamed", access: "controlled" });
});

test("sync to a controlled peer sends only settings, skills and network", async () => {
  const h = await testHost();
  createNetwork({ db: h.host.db, environmentId: h.host.environmentId }).setAccess("X", "X", "controlled");
  h.host.db.upsertPeer({
    hostId: "X",
    hostName: "X",
    address: "http://127.0.0.1:5",
    token: "tx",
    returnDeviceId: null,
    lastReachedAt: null,
    lastError: null,
  });
  h.host.db.upsertPeer({
    hostId: "Y",
    hostName: "Y",
    address: "http://127.0.0.1:6",
    token: "ty",
    returnDeviceId: null,
    lastReachedAt: null,
    lastError: null,
  });
  h.add({ id: "t1", title: "Session" });
  h.host.auth.mintDevice("phone");
  let sent: Record<string, unknown> | null = null;
  const p = createPeers(h.host, {
    lock: Effect.runSync(Semaphore.make(1)),
    targets: [],
    home: () => h.folder,
    syncSkills: () => undefined,
    transport: {
      request: (_method, url, _token, body) => {
        if (!url.endsWith("/sync/v2")) return Effect.fail(failure(`unexpected ${url}`));
        sent = body as Record<string, unknown>;
        return Effect.succeed({ protocolVersion: 2, fromEnvironmentId: "X", fromHostName: "X" });
      },
    },
  });
  p.recordChange("scale", 125);
  await Effect.runPromise(p.syncPeer("X"));
  expect(sent).not.toBeNull();
  expect(sent!).toMatchObject({ observations: [], peers: [], devices: [], threads: [] });
  expect(sent!.settings).toMatchObject({ scale: { value: 125 } });
  expect(sent!.skills).toEqual({});
  expect(sent!.network).toEqual([expect.objectContaining({ kind: "host", id: "X", access: "controlled" })]);
});

test("link controlled sends no peer token and mints nothing", async () => {
  const h = await testHost({
    outside: { network: { address: () => "http://127.0.0.1:99", port: () => 99 } },
  });
  let pairBody: Record<string, unknown> | null = null;
  const p = createPeers(h.host, {
    lock: Effect.runSync(Semaphore.make(1)),
    targets: [],
    home: () => h.folder,
    syncSkills: () => undefined,
    transport: {
      request: (method, url, _token, body) => {
        if (method === "GET" && url.endsWith("/.well-known/m4code/host"))
          return Effect.succeed({ environmentId: "X", hostName: "X", protocolVersion: 2, machine: "desktop" });
        if (url.endsWith("/pair")) {
          pairBody = body as Record<string, unknown>;
          return Effect.succeed({ token: "tx", environmentId: "X", hostName: "X", access: "full" });
        }
        if (url.endsWith("/sync/v2")) return Effect.succeed({ protocolVersion: 2, fromEnvironmentId: "X", fromHostName: "X" });
        return Effect.fail(failure(`unexpected ${url}`));
      },
    },
  });
  await Effect.runPromise(p.link("http://127.0.0.1:5", "123456", "controlled"));
  expect(pairBody).not.toBeNull();
  expect(pairBody!).toMatchObject({ host: { environmentId: h.host.environmentId, hostName: h.host.hostName } });
  expect(pairBody!).not.toHaveProperty("peer");
  expect(h.host.db.devices()).toEqual([]);
  expect(h.host.db.peer("X")).toMatchObject({ returnDeviceId: null, token: "tx" });
  expect(createNetwork({ db: h.host.db, environmentId: h.host.environmentId }).accessOf("X")).toBe("controlled");
});

test("a controlled code requires a working backlink, and a failed probe answers words", async () => {
  const x = await testHost();
  const failed = createPeers(x.host, {
    lock: Effect.runSync(Semaphore.make(1)),
    targets: [],
    home: () => x.folder,
    syncSkills: () => undefined,
    transport: { request: () => Effect.fail(failure("no answer")) },
  });
  const pairing = {
    deviceId: null,
    replaced: null,
    peer: { environmentId: "A", hostName: "A", address: "http://127.0.0.1:5", token: "ta" },
    host: { environmentId: "A", hostName: "A" },
    access: "controlled" as const,
    manual: true,
  };
  const refused = await Effect.runPromise(failed.paired(pairing));
  expect(refused).toEqual(expect.any(String));
  expect(x.host.db.peer("A")).toBeNull();
  const phone = await Effect.runPromise(
    failed.paired({ deviceId: null, replaced: null, peer: null, host: null, access: "controlled", manual: true }),
  );
  expect(phone).toBe("This code is for a computer that is Controlled only. Open a Full access code for a phone or browser.");

  const a = await testHost();
  let probed = 0;
  const p = createPeers(a.host, {
    lock: Effect.runSync(Semaphore.make(1)),
    targets: [],
    home: () => a.folder,
    syncSkills: () => undefined,
    transport: {
      request: (_method, url, token, body) => {
        if (!url.endsWith("/sync/v2")) return Effect.fail(failure(`unexpected ${url}`));
        if ((body as { fromEnvironmentId?: string }).fromEnvironmentId === "") probed += 1;
        expect(token).toBe("ta");
        return Effect.succeed({ protocolVersion: 2, fromEnvironmentId: "A", fromHostName: "A" });
      },
    },
  });
  const ok = await Effect.runPromise(p.paired({ ...pairing, manual: true }));
  expect(ok).toBeNull();
  expect(probed).toBe(1);
  expect(a.host.db.peer("A")).toMatchObject({ token: "ta", returnDeviceId: null, address: "http://127.0.0.1:5" });
  expect(createNetwork({ db: a.host.db, environmentId: a.host.environmentId }).accessOf("A")).toBe("controlled");
  expect(a.events.some((event) => event.type === "memberJoined" && event.member.id === "A")).toBe(true);
});

test("a removed host is refused on a non-manual code, revoking the new device", async () => {
  const h = await testHost();
  const net = createNetwork({ db: h.host.db, environmentId: h.host.environmentId });
  net.join("host", "A", "A", "full", null);
  net.remove("host", "A", "A");
  const device = h.host.auth.mintDevice("A");
  const p = createPeers(h.host, {
    lock: Effect.runSync(Semaphore.make(1)),
    targets: [],
    home: () => h.folder,
    syncSkills: () => undefined,
    transport: { request: () => Effect.succeed({ protocolVersion: 2, fromEnvironmentId: "A", fromHostName: "A" }) },
  });
  const refused = await Effect.runPromise(
    p.paired({
      deviceId: device.deviceId,
      replaced: null,
      peer: { environmentId: "A", hostName: "A", address: "http://127.0.0.1:5", token: "ta" },
      host: { environmentId: "A", hostName: "A" },
      access: "full",
      manual: false,
    }),
  );
  expect(refused).toEqual(expect.any(String));
  expect(h.host.auth.check(device.token)).toBeNull();
  expect(h.host.db.peer("A")).toBeNull();
});

test("removal reconciles tokens, peers and windows", async () => {
  const h = await testHost();
  const net = createNetwork({ db: h.host.db, environmentId: h.host.environmentId });
  const bMember = net.join("host", "B", "B", "full", null);
  const bDevice = h.host.auth.mintDevice("Peer · B");
  h.host.db.setDeviceHost(bDevice.deviceId, "B");
  h.host.db.upsertPeer({
    hostId: "B",
    hostName: "B",
    address: "http://127.0.0.1:5",
    token: "tb",
    returnDeviceId: bDevice.deviceId,
    lastReachedAt: null,
    lastError: null,
  });
  const cDevice = h.host.auth.mintDevice("Peer · C");
  h.host.db.setDeviceHost(cDevice.deviceId, "C");
  h.host.db.upsertPeer({
    hostId: "C",
    hostName: "C",
    address: "http://127.0.0.1:6",
    token: "tc",
    returnDeviceId: cDevice.deviceId,
    lastReachedAt: null,
    lastError: null,
  });
  const window = h.host.auth.redeem(h.host.auth.openInvite("B")!.code, "m4code Desktop (B)", null);
  if (!("token" in window)) throw new Error("not paired");
  const removed = {
    ...bMember,
    removed: true,
    revokedAt: Date.now(),
    updatedAt: bMember.updatedAt + 1,
    origin: "C",
  };
  const p = createPeers(h.host, {
    lock: Effect.runSync(Semaphore.make(1)),
    targets: [],
    home: () => h.folder,
    syncSkills: () => undefined,
    transport: { request: () => Effect.fail(failure("unexpected")) },
  });
  await Effect.runPromise(
    p.peer(
      "/sync/v2",
      { device: cDevice.deviceId, scopes: ["orchestrate"] },
      { protocolVersion: 2, fromEnvironmentId: "C", fromHostName: "C", network: [removed] },
    ),
  );
  expect(h.host.auth.check(bDevice.token)).toBeNull();
  expect(h.host.auth.check(window.token)).toBeNull();
  expect(h.host.auth.check(cDevice.token)).not.toBeNull();
  expect(h.host.db.peer("B")).toBeNull();
  expect(h.host.db.peer("C")).not.toBeNull();
  expect(net.isRemoved("host", "B")).toBe(true);
});

test("downgrading a peer to controlled revokes its tokens and windows", async () => {
  const h = await testHost();
  const net = createNetwork({ db: h.host.db, environmentId: h.host.environmentId });
  net.join("host", "B", "B", "full", null);
  const bDevice = h.host.auth.mintDevice("Peer · B");
  h.host.db.setDeviceHost(bDevice.deviceId, "B");
  h.host.db.upsertPeer({
    hostId: "B",
    hostName: "B",
    address: "http://127.0.0.1:5",
    token: "tb",
    returnDeviceId: bDevice.deviceId,
    lastReachedAt: null,
    lastError: null,
  });
  const window = h.host.auth.redeem(h.host.auth.openInvite("B")!.code, "m4code Desktop (B)", null);
  if (!("token" in window)) throw new Error("not paired");
  const p = createPeers(h.host, {
    lock: Effect.runSync(Semaphore.make(1)),
    targets: [],
    home: () => h.folder,
    syncSkills: () => undefined,
    transport: {
      request: (_method, url) =>
        url.endsWith("/sync/v2")
          ? Effect.succeed({ protocolVersion: 2, fromEnvironmentId: "B", fromHostName: "B" })
          : Effect.fail(failure(`unexpected ${url}`)),
    },
  });
  await Effect.runPromise(p.setAccess("B", "controlled"));
  expect(net.accessOf("B")).toBe("controlled");
  expect(h.host.auth.check(bDevice.token)).toBeNull();
  expect(h.host.auth.check(window.token)).toBeNull();
  expect(h.host.db.peer("B")).toMatchObject({ returnDeviceId: null });
  expect(p.list().find((peer) => peer.hostId === "B")).toMatchObject({ linked: true, access: "controlled" });
});

test("leaving revokes every paired device and clears the network", async () => {
  const h = await testHost();
  const phone = h.host.auth.mintDevice("phone");
  const window = h.host.auth.redeem(h.host.auth.openInvite(null)!.code, "window", null);
  if (!("token" in window)) throw new Error("not paired");
  const net = createNetwork({ db: h.host.db, environmentId: h.host.environmentId });
  net.join("host", "P", "P", "full", null);
  const pDevice = h.host.auth.mintDevice("Peer · P");
  h.host.db.setDeviceHost(pDevice.deviceId, "P");
  h.host.db.upsertPeer({
    hostId: "P",
    hostName: "P",
    address: "http://127.0.0.1:8",
    token: "tp",
    returnDeviceId: pDevice.deviceId,
    lastReachedAt: null,
    lastError: null,
  });
  const p = createPeers(h.host, {
    lock: Effect.runSync(Semaphore.make(1)),
    targets: [],
    home: () => h.folder,
    syncSkills: () => undefined,
    transport: {
      request: (_method, url) =>
        url.endsWith("/sync/v2")
          ? Effect.succeed({ protocolVersion: 2, fromEnvironmentId: "P", fromHostName: "P" })
          : Effect.fail(failure(`unexpected ${url}`)),
    },
  });
  await Effect.runPromise(p.unlink(h.host.environmentId));
  expect(h.host.auth.check(phone.token)).toBeNull();
  expect(h.host.auth.check(window.token)).toBeNull();
  expect(h.host.auth.check(pDevice.token)).toBeNull();
  expect(h.host.db.devices()).toEqual([]);
  expect(h.host.db.peers()).toEqual([]);
  expect(createNetwork({ db: h.host.db, environmentId: h.host.environmentId }).members()).toEqual([]);
});

test("mesh links to a discovered full host and a controlled host", async () => {
  const h = await testHost({
    outside: { network: { address: () => "http://127.0.0.1:99", port: () => 99 } },
  });
  const fullId = "zzzz-full";
  const ctlId = "zzzz-ctl";
  const net = createNetwork({ db: h.host.db, environmentId: h.host.environmentId });
  net.setAccess(ctlId, "Controlled", "controlled");
  h.host.db.upsertPeer({
    hostId: "B",
    hostName: "B",
    address: "http://127.0.0.1:2",
    token: "tb",
    returnDeviceId: null,
    lastReachedAt: null,
    lastError: null,
  });
  const pairBodies: Record<string, Record<string, unknown>> = {};
  const invites: string[] = [];
  const transport: PeerTransport = {
    request: (method, url, _token, body) => {
      if (method === "GET" && url.endsWith("/.well-known/m4code/host")) {
        const id = url.includes("127.0.0.1:3") ? fullId : ctlId;
        return Effect.succeed({ environmentId: id, hostName: id, protocolVersion: 2, machine: "desktop" });
      }
      if (url.endsWith("/peer-invite")) {
        const id = (body as { hostId: string }).hostId;
        invites.push(id);
        return Effect.succeed({
          hostId: id,
          hostName: id,
          address: id === fullId ? "http://127.0.0.1:3" : "http://127.0.0.1:4",
          code: "123456",
          expiresAt: Date.now() + 60_000,
        });
      }
      if (url.endsWith("/pair")) {
        const id = url.includes("127.0.0.1:3") ? fullId : ctlId;
        pairBodies[id] = body as Record<string, unknown>;
        return Effect.succeed({ token: `t-${id}`, environmentId: id, hostName: id, access: "full" });
      }
      if (url.endsWith("/sync/v2")) {
        if (url.includes("127.0.0.1:2"))
          return Effect.succeed({
            protocolVersion: 2,
            fromEnvironmentId: "B",
            fromHostName: "B",
            peers: [fullId, ctlId].map((id) => ({
              hostId: id,
              hostName: id,
              address: id === fullId ? "http://127.0.0.1:3" : "http://127.0.0.1:4",
              reachable: true,
              clients: [],
              threads: [],
            })),
          });
        const id = url.includes("127.0.0.1:3") ? fullId : ctlId;
        return Effect.succeed({ protocolVersion: 2, fromEnvironmentId: id, fromHostName: id });
      }
      return Effect.fail(failure(`unexpected ${method} ${url}`));
    },
  };
  const p = createPeers(h.host, {
    lock: Effect.runSync(Semaphore.make(1)),
    targets: [],
    home: () => h.folder,
    syncSkills: () => undefined,
    transport,
  });
  await Effect.runPromise(p.sync);
  await expect
    .poll(() => p.list().filter((peer) => peer.hostId === fullId || peer.hostId === ctlId).every((peer) => peer.linked), {
      timeout: 5_000,
      interval: 20,
    })
    .toBe(true);
  expect(invites).toContain(fullId);
  expect(invites).toContain(ctlId);
  expect(pairBodies[fullId]).toHaveProperty("peer");
  expect(pairBodies[ctlId]).not.toHaveProperty("peer");
  expect(h.host.db.peer(fullId)).toMatchObject({ token: `t-${fullId}` });
  expect(h.host.db.peer(fullId)!.returnDeviceId).not.toBeNull();
  expect(h.host.db.peer(ctlId)).toMatchObject({ token: `t-${ctlId}`, returnDeviceId: null });
  expect(net.accessOf(ctlId)).toBe("controlled");
  expect(p.list().find((peer) => peer.hostId === fullId)?.access).toBe("full");
  expect(p.list().find((peer) => peer.hostId === ctlId)?.access).toBe("controlled");
}, 15_000);

test("mesh skips removed hosts and does not record a removed host named by a peer", async () => {
  const h = await testHost({
    outside: { network: { address: () => "http://127.0.0.1:99", port: () => 99 } },
  });
  const net = createNetwork({ db: h.host.db, environmentId: h.host.environmentId });
  net.join("host", "Gone", "Gone", "full", null);
  net.remove("host", "Gone", "Gone");
  for (const [id, addr] of [["B", "http://127.0.0.1:2"], ["C", "http://127.0.0.1:6"]] as const) {
    h.host.db.upsertPeer({
      hostId: id,
      hostName: id,
      address: addr,
      token: `t${id}`,
      returnDeviceId: null,
      lastReachedAt: null,
      lastError: null,
    });
  }
  let named: string[] = ["Gone"];
  const urls: string[] = [];
  const p = createPeers(h.host, {
    lock: Effect.runSync(Semaphore.make(1)),
    targets: [],
    home: () => h.folder,
    syncSkills: () => undefined,
    transport: {
      request: (_method, url) => {
        urls.push(url);
        if (url.endsWith("/sync/v2"))
          return Effect.succeed({
            protocolVersion: 2,
            fromEnvironmentId: "B",
            fromHostName: "B",
            peers: named.map((id) => ({
              hostId: id,
              hostName: id,
              address: "http://127.0.0.1:7",
              reachable: true,
              clients: [],
              threads: [],
            })),
          });
        return Effect.fail(failure(`unexpected ${url}`));
      },
    },
  });
  await Effect.runPromise(p.syncPeer("B"));
  expect(p.list().some((peer) => peer.hostId === "Gone")).toBe(false);
  h.host.peerBook.recordDiscovered({
    hostId: "Gone",
    hostName: "Gone",
    address: "http://127.0.0.1:7",
    viaHostId: "C",
    reachable: true,
  });
  named = [];
  await Effect.runPromise(p.syncPeer("B"));
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(urls.some((url) => url.includes("/peer-invite") || url.includes("127.0.0.1:7"))).toBe(false);
}, 10_000);

test("a two-host merge does not ping-pong", async () => {
  const a = await testHost();
  const b = await testHost();
  const netA = createNetwork({ db: a.host.db, environmentId: a.host.environmentId });
  netA.join("host", a.host.environmentId, "A", "full", null);
  netA.join("host", b.host.environmentId, "B", "full", null);
  createNetwork({ db: b.host.db, environmentId: b.host.environmentId }).merge(netA.members(), a.host.environmentId);
  const onA = a.host.auth.mintDevice("Peer · B");
  a.host.db.setDeviceHost(onA.deviceId, b.host.environmentId);
  const onB = b.host.auth.mintDevice("Peer · A");
  b.host.db.setDeviceHost(onB.deviceId, a.host.environmentId);
  a.host.db.upsertPeer({
    hostId: b.host.environmentId,
    hostName: "B",
    address: "http://127.0.0.1:21",
    token: onB.token,
    returnDeviceId: onA.deviceId,
    lastReachedAt: null,
    lastError: null,
  });
  b.host.db.upsertPeer({
    hostId: a.host.environmentId,
    hostName: "A",
    address: "http://127.0.0.1:22",
    token: onA.token,
    returnDeviceId: onB.deviceId,
    lastReachedAt: null,
    lastError: null,
  });
  const pB = createPeers(b.host, {
    lock: Effect.runSync(Semaphore.make(1)),
    targets: [],
    home: () => b.folder,
    syncSkills: () => undefined,
    transport: {
      request: (_method, _url, token, body) => {
        calls.push("B");
        const identity = a.host.auth.check(token ?? "");
        if (identity === null) return Effect.fail(failure("bad token"));
        return pA.peer("/sync/v2", identity, body).pipe(Effect.map((answer) => answer.body));
      },
    },
  });
  const calls: string[] = [];
  const pA: PeerService = createPeers(a.host, {
    lock: Effect.runSync(Semaphore.make(1)),
    targets: [],
    home: () => a.folder,
    syncSkills: () => undefined,
    transport: {
      request: (method, url, token, body) => {
        if (method !== "POST" || url !== "http://127.0.0.1:21/sync/v2") return Effect.fail(failure(`unexpected ${method} ${url}`));
        calls.push("A");
        const identity = b.host.auth.check(token ?? "");
        if (identity === null) return Effect.fail(failure("bad token"));
        return pB.peer("/sync/v2", identity, body).pipe(
          Effect.flatMap((answer) =>
            answer.status === 200 ? Effect.succeed(answer.body) : Effect.fail(failure(JSON.stringify(answer.body))),
          ),
        );
      },
    },
  });
  await Effect.runPromise(pA.syncPeer(b.host.environmentId));
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(calls).toEqual(["A"]);
  // A real change goes over once, and B has nobody else to pass it on to.
  calls.length = 0;
  pA.clientJoined("phone", "Phone");
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(calls).toEqual(["A"]);
  expect(createNetwork({ db: b.host.db, environmentId: b.host.environmentId }).get("client", "phone")?.name).toBe("Phone");
}, 10_000);

test("a code opened before a host is lowered or removed stops working", async () => {
  const h = await testHost();
  const net = createNetwork({ db: h.host.db, environmentId: h.host.environmentId });
  net.join("host", "A", "A", "full", null);
  const p = makePeers(h);
  const lowering = h.host.auth.openPairing().code;
  await Effect.runPromise(p.setAccess("A", "controlled"));
  expect(h.host.auth.pairingOpen).toBe(false);
  expect(h.host.auth.redeem(lowering, "phone", null)).toMatchObject({
    message: expect.stringContaining("Pairing is not open"),
  });
  // Sweeps do not close a fresh code just because the host is already controlled.
  const after = h.host.auth.openPairing().code;
  await Effect.runPromise(p.sync);
  expect(h.host.auth.pairingOpen).toBe(true);
  net.join("host", "B", "B", "full", null);
  const removing = h.host.auth.openPairing().code;
  await Effect.runPromise(p.unlink("B"));
  expect(h.host.auth.pairingOpen).toBe(false);
  expect(h.host.auth.redeem(after, "phone", null)).toMatchObject({
    message: expect.stringContaining("Pairing is not open"),
  });
  expect(h.host.auth.redeem(removing, "phone", null)).toMatchObject({
    message: expect.stringContaining("Pairing is not open"),
  });
});

test("a non-manual code from a controlled host is refused and revokes the new device", async () => {
  const h = await testHost();
  createNetwork({ db: h.host.db, environmentId: h.host.environmentId }).setAccess("A", "A", "controlled");
  const dev = h.host.auth.mintDevice("A");
  const p = makePeers(h, {
    request: () => Effect.succeed({ protocolVersion: 2, fromEnvironmentId: "A", fromHostName: "A" }),
  });
  const refused = await Effect.runPromise(
    p.paired({
      deviceId: dev.deviceId,
      replaced: null,
      peer: { environmentId: "A", hostName: "A", address: "http://127.0.0.1:5", token: "ta" },
      host: { environmentId: "A", hostName: "A" },
      access: "full",
      manual: false,
    }),
  );
  expect(refused).toContain("Controlled");
  expect(h.host.auth.check(dev.token)).toBeNull();
  expect(h.host.db.peer("A")).toBeNull();
});

test("a non-manual pairing does not write a member entry", async () => {
  const h = await testHost();
  const dev = h.host.auth.mintDevice("A");
  const p = makePeers(h, {
    request: () => Effect.succeed({ protocolVersion: 2, fromEnvironmentId: "A", fromHostName: "A" }),
  });
  const result = await Effect.runPromise(
    p.paired({
      deviceId: dev.deviceId,
      replaced: null,
      peer: { environmentId: "A", hostName: "A", address: "http://127.0.0.1:5", token: "ta" },
      host: { environmentId: "A", hostName: "A" },
      access: "full",
      manual: false,
    }),
  );
  expect(result).toBeNull();
  expect(h.host.db.peer("A")).not.toBeNull();
  expect(createNetwork({ db: h.host.db, environmentId: h.host.environmentId }).get("host", "A")).toBeNull();
});

test("reconcile revokes controlled hosts' tokens even without a peer row", async () => {
  const h = await testHost();
  const net = createNetwork({ db: h.host.db, environmentId: h.host.environmentId });
  net.setAccess("A", "A", "controlled");
  const dev = h.host.auth.mintDevice("one-way");
  h.host.db.setDeviceHost(dev.deviceId, "A");
  const p = makePeers(h);
  await Effect.runPromise(p.sync);
  expect(h.host.auth.check(dev.token)).toBeNull();
  expect(h.host.db.devices()).toEqual([]);
});

test("peerForThread prefers a full peer over a controlled one claiming the same session", async () => {
  const h = await testHost();
  const thread = h.add({ id: "claimed-thread" });
  const net = createNetwork({ db: h.host.db, environmentId: h.host.environmentId });
  net.setAccess("A", "A", "controlled");
  for (const id of ["A", "B"])
    h.host.db.upsertPeer({
      hostId: id,
      hostName: id,
      address: `http://127.0.0.1:${id === "A" ? 5 : 6}`,
      token: `t${id}`,
      returnDeviceId: null,
      lastReachedAt: null,
      lastError: null,
    });
  h.host.peerBook.recordThreads("A", [thread]);
  h.host.peerBook.recordThreads("B", [thread]);
  expect(peerForThread(h.host, thread.id)?.hostId).toBe("B");
  h.host.peerBook.recordThreads("B", []);
  expect(peerForThread(h.host, thread.id)?.hostId).toBe("A");
});

test("entering a controlled code with other peers refuses without losing the network", async () => {
  const h = await testHost({
    outside: { network: { address: () => "http://127.0.0.1:99", port: () => 99 } },
  });
  h.host.db.upsertPeer({
    hostId: "B",
    hostName: "B",
    address: "http://127.0.0.1:6",
    token: "tb",
    returnDeviceId: null,
    lastReachedAt: null,
    lastError: null,
  });
  const p = makePeers(h, {
    request: (method, url) => {
      if (method === "GET" && url.endsWith("/.well-known/m4code/host"))
        return Effect.succeed({ environmentId: "X", hostName: "X", protocolVersion: 2, machine: "desktop" });
      if (url.endsWith("/pair"))
        return Effect.succeed({ token: "", environmentId: "X", hostName: "X", access: "controlled" });
      return Effect.fail(failure(`unexpected ${url}`));
    },
  });
  const result = await Effect.runPromise(Effect.result(p.link("http://127.0.0.1:5", "123456", "full")));
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: { message: "This computer already belongs to a network. Leave it first." },
  });
  expect(h.host.db.peer("B")).not.toBeNull();
  expect(h.host.db.peer("X")).toBeNull();
  expect(h.host.db.devices()).toEqual([]);
  expect(createNetwork({ db: h.host.db, environmentId: h.host.environmentId }).accessOf(h.host.environmentId)).toBe("full");
});

test("a controlled host cannot join this full host that already belongs to a network", async () => {
  const h = await testHost();
  h.host.db.upsertPeer({
    hostId: "B",
    hostName: "B",
    address: "http://127.0.0.1:6",
    token: "tb",
    returnDeviceId: null,
    lastReachedAt: null,
    lastError: null,
  });
  const dev = h.host.auth.mintDevice("A");
  let calls = 0;
  const p = makePeers(h, {
    request: () => {
      calls += 1;
      return Effect.succeed({ protocolVersion: 2, fromEnvironmentId: "A", fromHostName: "A" });
    },
  });
  const refused = await Effect.runPromise(
    p.paired({
      deviceId: dev.deviceId,
      replaced: null,
      peer: { environmentId: "A", hostName: "A", address: "http://127.0.0.1:5", token: "ta" },
      host: { environmentId: "A", hostName: "A", gives: "controlled" },
      access: "full",
      manual: true,
    }),
  );
  expect(refused).toBe(
    `${h.host.hostName} already belongs to a network with other computers. Remove it there first, or give it Full access.`,
  );
  expect(calls).toBe(0);
  expect(h.host.auth.check(dev.token)).toBeNull();
  expect(h.host.db.peer("A")).toBeNull();
});

test("/peer-unlink with network:true only drops the local link and pushes nothing", async () => {
  const h = await testHost();
  const dev = h.host.auth.mintDevice("Peer · A");
  h.host.db.setDeviceHost(dev.deviceId, "A");
  h.host.db.upsertPeer({
    hostId: "A",
    hostName: "A",
    address: "http://127.0.0.1:5",
    token: "ta",
    returnDeviceId: dev.deviceId,
    lastReachedAt: Date.now(),
    lastError: null,
  });
  let pushes = 0;
  const p = makePeers(h, {
    request: () => {
      pushes += 1;
      return Effect.fail(failure("no push"));
    },
  });
  const answer = await Effect.runPromise(
    p.peer(
      "/peer-unlink",
      { device: dev.deviceId, scopes: ["orchestrate"] },
      { environmentId: "A", network: true },
    ),
  );
  expect(answer.status).toBe(200);
  expect(h.host.db.peer("A")).toBeNull();
  expect(h.host.auth.check(dev.token)).toBeNull();
  expect(createNetwork({ db: h.host.db, environmentId: h.host.environmentId }).get("host", "A")).toBeNull();
  expect(pushes).toBe(0);
});

test("unlink sends network:true on the legacy unlink route", async () => {
  const h = await testHost();
  const dev = h.host.auth.mintDevice("Peer · X");
  h.host.db.setDeviceHost(dev.deviceId, "X");
  h.host.db.upsertPeer({
    hostId: "X",
    hostName: "X",
    address: "http://127.0.0.1:5",
    token: "tx",
    returnDeviceId: dev.deviceId,
    lastReachedAt: Date.now(),
    lastError: null,
  });
  const calls: { url: string; body: unknown }[] = [];
  const p = makePeers(h, {
    request: (_method, url, _token, body) => {
      calls.push({ url, body });
      if (url.endsWith("/sync/v2"))
        return Effect.succeed({ protocolVersion: 2, fromEnvironmentId: "X", fromHostName: "X" });
      if (url.endsWith("/peer-unlink")) return Effect.succeed({ ok: true });
      return Effect.fail(failure(`unexpected ${url}`));
    },
  });
  await Effect.runPromise(p.unlink("X"));
  await expect.poll(() => calls.some((call) => call.url.endsWith("/peer-unlink")), { timeout: 2_000 }).toBe(true);
  expect(calls.find((call) => call.url.endsWith("/peer-unlink"))?.body).toEqual({
    environmentId: h.host.environmentId,
    network: true,
  });
});

test("a user code can re-add or upgrade a controlled host", async () => {
  const h = await testHost({
    outside: { network: { address: () => "http://127.0.0.1:99", port: () => 99 } },
  });
  const net = createNetwork({ db: h.host.db, environmentId: h.host.environmentId });
  net.join("host", "X", "X", "controlled", null);
  net.remove("host", "X", "X");
  let issued = 0;
  const p = makePeers(h, {
    request: (method, url) => {
      if (method === "GET" && url.endsWith("/.well-known/m4code/host"))
        return Effect.succeed({ environmentId: "X", hostName: "X", protocolVersion: 2, machine: "desktop" });
      if (url.endsWith("/pair")) {
        issued += 1;
        return Effect.succeed({ token: `tx${issued}`, environmentId: "X", hostName: "X", access: "full" });
      }
      if (url.endsWith("/sync/v2"))
        return Effect.succeed({ protocolVersion: 2, fromEnvironmentId: "X", fromHostName: "X" });
      return Effect.fail(failure(`unexpected ${url}`));
    },
  });
  await Effect.runPromise(p.link("http://127.0.0.1:5", "111111", "full"));
  expect(net.get("host", "X")).toMatchObject({ removed: false, access: "full" });
  expect(h.host.db.peer("X")).toMatchObject({ token: "tx1" });
  net.setAccess("X", "X", "controlled");
  await Effect.runPromise(p.link("http://127.0.0.1:5", "222222", "full"));
  expect(net.get("host", "X")).toMatchObject({ removed: false, access: "full" });
  expect(h.host.db.peer("X")).toMatchObject({ token: "tx2" });
});

test("lowering this host tells its peers before dropping them", async () => {
  const h = await testHost({
    outside: { network: { address: () => "http://127.0.0.1:99", port: () => 99 } },
  });
  const dev = h.host.auth.mintDevice("Peer · B");
  h.host.db.setDeviceHost(dev.deviceId, "B");
  h.host.db.upsertPeer({
    hostId: "B",
    hostName: "B",
    address: "http://127.0.0.1:5",
    token: "tb",
    returnDeviceId: dev.deviceId,
    lastReachedAt: Date.now(),
    lastError: null,
  });
  const sent: unknown[] = [];
  const p = makePeers(h, {
    request: (_method, url, _token, body) => {
      if (url.endsWith("/sync/v2")) {
        sent.push(body);
        return Effect.succeed({ protocolVersion: 2, fromEnvironmentId: "B", fromHostName: "B" });
      }
      return Effect.fail(failure(`unexpected ${url}`));
    },
  });
  await Effect.runPromise(p.setAccess(h.host.environmentId, "controlled"));
  expect(sent.length).toBeGreaterThan(0);
  expect((sent[0] as { network: { id: string; access: string }[] }).network).toEqual(
    expect.arrayContaining([expect.objectContaining({ id: h.host.environmentId, access: "controlled" })]),
  );
  expect(h.host.db.peers()).toEqual([]);
  expect(p.access()).toBe("controlled");
});

test("setAccess for another host does not wait for an offline push", async () => {
  const h = await testHost();
  const net = createNetwork({ db: h.host.db, environmentId: h.host.environmentId });
  net.join("host", "X", "X", "full", null);
  const dev = h.host.auth.mintDevice("Peer · X");
  h.host.db.setDeviceHost(dev.deviceId, "X");
  h.host.db.upsertPeer({
    hostId: "X",
    hostName: "X",
    address: "http://127.0.0.1:5",
    token: "tx",
    returnDeviceId: dev.deviceId,
    lastReachedAt: Date.now(),
    lastError: null,
  });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const p = makePeers(h, {
    request: () => Effect.promise(() => gate).pipe(Effect.andThen(Effect.fail(failure("offline")))),
  });
  const outcome = await Promise.race([
    Effect.runPromise(p.setAccess("X", "controlled")).then(() => "done"),
    new Promise<string>((resolve) => setTimeout(() => resolve("timeout"), 500)),
  ]);
  release();
  expect(outcome).toBe("done");
  expect(net.accessOf("X")).toBe("controlled");
  expect(h.host.auth.check(dev.token)).toBeNull();
  expect(h.host.db.peer("X")).toMatchObject({ returnDeviceId: null });
});

test("a controlled host does not record its controller in the peer book on every sync", async () => {
  const h = await testHost();
  const net = createNetwork({ db: h.host.db, environmentId: h.host.environmentId });
  net.setAccess(h.host.environmentId, h.host.hostName, "controlled");
  const dev = h.host.auth.mintDevice("controller token");
  h.host.db.setDeviceHost(dev.deviceId, "A");
  const p = makePeers(h, { request: () => Effect.fail(failure("unexpected")) });
  h.events.length = 0;
  const answer = await Effect.runPromise(
    p.peer(
      "/sync/v2",
      { device: dev.deviceId, scopes: ["orchestrate"] },
      {
        protocolVersion: 2,
        fromEnvironmentId: "A",
        fromHostName: "A",
        fromMachine: "laptop",
        devices: [
          {
            id: "d1",
            name: "phone",
            scopes: ["read"],
            pairedAt: 1,
            lastSeenAt: null,
            current: false,
            online: false,
            clientKind: null,
            clientId: null,
            peerLink: false,
          },
        ],
      },
    ),
  );
  expect(answer.status).toBe(200);
  expect(h.host.peerBook.machineOf("A")).toBeNull();
  expect(h.host.peerBook.clientsOf("A")).toEqual([]);
  expect(h.events.filter((event) => event.type === "peers")).toHaveLength(0);
});

test("two hosts linking at once settle deterministically in both id orders and with random delays", async () => {
  const orders = new Set<string>();
  for (let round = 0; round < 20; round++) {
    const make = async (port: number) => {
      const base = `http://127.0.0.1:${port}`;
      const h = await testHost({
        outside: { network: { address: () => base, port: () => port } },
      });
      return { h, base };
    };
    const first = await make(43_000 + round * 2);
    const second = await make(43_001 + round * 2);
    const [a, b] = round % 2 === 0 ? [first, second] : [second, first];
    orders.add(a.h.host.environmentId < b.h.host.environmentId ? "lt" : "gt");
    const made = {} as { a: PeerService; b: PeerService };
    const route = (
      self: { h: TestHost; base: string; service: () => PeerService },
      target: { h: TestHost; base: string; service: () => PeerService },
    ): PeerTransport => ({
      request: (method, url, token, body) =>
        // In the first rounds, one in each id order, the link that wins takes longer to check than the other side's refusal.
        Effect.sleep(round < 2 && url.endsWith("/sync/v2") ? "1200 millis" : `${Math.floor(Math.random() * 8)} millis`).pipe(
          Effect.andThen(
            Effect.suspend(() => {
              if (!url.startsWith(target.base))
                return Effect.fail(failure(`wrong target ${url} for ${self.base}`));
              const path = url.slice(target.base.length);
              if (method === "GET" && path === "/.well-known/m4code/host")
                return Effect.succeed({
                  environmentId: target.h.host.environmentId,
                  hostName: target.h.host.hostName,
                  protocolVersion: 2,
                  machine: "desktop",
                });
              if (method === "POST" && path === "/pair") {
                const value = body as {
                  code: string;
                  name: string;
                  replaces?: string | null;
                  peer?: unknown;
                  host?: unknown;
                };
                const auth = target.h.host.auth;
                const db = target.h.host.db;
                const replaces = value.replaces ?? null;
                const replaced = replaces === null ? null : (auth.check(replaces)?.device ?? null);
                const peer = value.peer ?? null;
                const peerObj = typeof peer === "object" && peer !== null && !Array.isArray(peer);
                const device = auth.redeem(value.code, value.name, replaces, {
                  peer: peerObj,
                  revokeReplaced: false,
                });
                if ("message" in device)
                  return Effect.fail(failure(device.message, new PeerRefusal(device.message, 403)));
                return target.service().paired({
                  deviceId: device.deviceId,
                  replaced,
                  peer,
                  host: value.host ?? null,
                  access: device.access,
                  manual: device.manual,
                }).pipe(
                  Effect.flatMap((refusal) => {
                    if (refusal !== null) {
                      if (device.deviceId !== null) db.revokeDevice(device.deviceId);
                      return Effect.fail(failure(refusal, new PeerRefusal(refusal, refusal === LINKING_AT_ONCE ? 409 : 403)));
                    }
                    if (replaced !== null) db.revokeDevice(replaced);
                    return Effect.succeed({
                      token: device.token,
                      hostName: target.h.host.hostName,
                      environmentId: target.h.host.environmentId,
                      address: target.base,
                      access: device.access,
                    });
                  }),
                );
              }
              if (method === "POST" && path === "/sync/v2") {
                const identity = target.h.host.auth.check(token ?? "");
                if (identity === null)
                  return Effect.fail(
                    failure("This device is not paired, or its pairing was revoked.", new PeerRefusal("unauthorized", 401)),
                  );
                return target.service().peer("/sync/v2", identity, body).pipe(
                  Effect.flatMap((answer) => {
                    if (answer.status === 200) return Effect.succeed(answer.body);
                    const words = (answer.body as { error?: string } | null)?.error ?? `HTTP ${answer.status}`;
                    return Effect.fail(failure(words, new PeerRefusal(words, answer.status)));
                  }),
                );
              }
              return Effect.fail(failure(`unexpected ${method} ${url}`));
            }),
          ),
        ),
    });
    const nodeA = { h: a.h, base: a.base, service: () => made.a };
    const nodeB = { h: b.h, base: b.base, service: () => made.b };
    const pa = makePeers(a.h, route(nodeA, nodeB));
    const pb = makePeers(b.h, route(nodeB, nodeA));
    made.a = pa;
    made.b = pb;
    const codeA = a.h.host.auth.openPairing().code;
    const codeB = b.h.host.auth.openPairing().code;
    const [left, right] = await Promise.all([
      Effect.runPromise(Effect.result(pa.link(b.base, codeB, "full"))),
      Effect.runPromise(Effect.result(pb.link(a.base, codeA, "full"))),
    ]);
    expect(left._tag).toBe("Success");
    expect(right._tag).toBe("Success");
    const atA = a.h.host.db.peer(b.h.host.environmentId);
    const atB = b.h.host.db.peer(a.h.host.environmentId);
    expect(atA).not.toBeNull();
    expect(atB).not.toBeNull();
    expect(atA!.returnDeviceId).not.toBeNull();
    expect(atB!.returnDeviceId).not.toBeNull();
    expect(b.h.host.auth.check(atA!.token)?.device).toBe(atB!.returnDeviceId);
    expect(a.h.host.auth.check(atB!.token)?.device).toBe(atA!.returnDeviceId);
    await closeTestHosts();
  }
  expect([...orders].sort()).toEqual(["gt", "lt"]);
}, 60_000);

test("a 401 from a full peer relinks through another member, never the dead token", async () => {
  const xBase = "http://127.0.0.1:51";
  const bBase = "http://127.0.0.1:52";
  const h = await testHost({
    outside: { network: { address: () => "http://127.0.0.1:99", port: () => 99 } },
  });
  const xDevice = h.host.auth.mintDevice("Peer · X");
  h.host.db.setDeviceHost(xDevice.deviceId, "X");
  h.host.db.upsertPeer({
    hostId: "X",
    hostName: "X",
    address: xBase,
    token: "dead",
    returnDeviceId: xDevice.deviceId,
    lastReachedAt: Date.now(),
    lastError: null,
  });
  const bDevice = h.host.auth.mintDevice("Peer · B");
  h.host.db.setDeviceHost(bDevice.deviceId, "B");
  h.host.db.upsertPeer({
    hostId: "B",
    hostName: "B",
    address: bBase,
    token: "tb",
    returnDeviceId: bDevice.deviceId,
    lastReachedAt: Date.now(),
    lastError: null,
  });
  const seen: { method: string; url: string; token: string | null; body: unknown }[] = [];
  const p = makePeers(h, {
    request: (method, url, token, body) => {
      seen.push({ method, url, token, body });
      if (method === "GET" && url === `${xBase}/.well-known/m4code/host`)
        return Effect.succeed({ environmentId: "X", hostName: "X", protocolVersion: 2, machine: "desktop" });
      if (method === "POST" && url === `${bBase}/peer-invite`)
        return Effect.succeed({
          hostId: "X",
          hostName: "X",
          address: xBase,
          code: "654321",
          expiresAt: Date.now() + 60_000,
        });
      if (method === "POST" && url === `${xBase}/pair`)
        return Effect.succeed({ token: "fresh", environmentId: "X", hostName: "X", access: "full" });
      if (method === "POST" && url === `${xBase}/sync/v2`) {
        if (token === "dead")
          return Effect.fail(
            failure("This device is not paired, or its pairing was revoked.", new PeerRefusal("unauthorized", 401)),
          );
        if (token === "fresh")
          return Effect.succeed({ protocolVersion: 2, fromEnvironmentId: "X", fromHostName: "X" });
      }
      return Effect.fail(failure(`unexpected ${method} ${url}`));
    },
  });
  const first = await Effect.runPromise(Effect.result(p.syncPeer("X")));
  expect(first._tag).toBe("Failure");
  await expect
    .poll(() => h.host.db.peer("X")?.token, { timeout: 5_000, interval: 10 })
    .toBe("fresh");
  expect(
    seen.some(
      (call) =>
        call.url === `${bBase}/peer-invite` &&
        call.token === "tb" &&
        (call.body as { hostId?: string; hops?: number }).hostId === "X" &&
        (call.body as { hops?: number }).hops === 1,
    ),
  ).toBe(true);
  expect(seen.some((call) => call.url === `${xBase}/peer-code`)).toBe(false);
}, 15_000);

test("a refused self-heal keeps the mesh backoff", async () => {
  const xBase = "http://127.0.0.1:53";
  const bBase = "http://127.0.0.1:54";
  const h = await testHost({
    outside: { network: { address: () => "http://127.0.0.1:99", port: () => 99 } },
  });
  for (const [id, base, token] of [["X", xBase, "dead"], ["B", bBase, "tb"]] as const) {
    const device = h.host.auth.mintDevice(`Peer · ${id}`);
    h.host.db.setDeviceHost(device.deviceId, id);
    h.host.db.upsertPeer({
      hostId: id,
      hostName: id,
      address: base,
      token,
      returnDeviceId: device.deviceId,
      lastReachedAt: Date.now(),
      lastError: null,
    });
  }
  let invites = 0;
  const p = makePeers(h, {
    request: (method, url, token) => {
      if (method === "GET" && url === `${xBase}/.well-known/m4code/host`)
        return Effect.succeed({ environmentId: "X", hostName: "X", protocolVersion: 2, machine: "desktop" });
      if (method === "POST" && url === `${bBase}/peer-invite`) {
        invites += 1;
        return Effect.succeed({
          hostId: "X",
          hostName: "X",
          address: xBase,
          code: "654321",
          expiresAt: Date.now() + 60_000,
        });
      }
      if (method === "POST" && url === `${xBase}/pair`)
        return Effect.fail(failure("This computer was removed from the network.", new PeerRefusal("removed", 403)));
      if (method === "POST" && url === `${xBase}/sync/v2` && token === "dead")
        return Effect.fail(failure("revoked", new PeerRefusal("revoked", 401)));
      return Effect.fail(failure(`unexpected ${method} ${url}`));
    },
  });
  expect((await Effect.runPromise(Effect.result(p.syncPeer("X"))))._tag).toBe("Failure");
  await expect.poll(() => invites, { timeout: 3_000, interval: 10 }).toBe(1);
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect((await Effect.runPromise(Effect.result(p.syncPeer("X"))))._tag).toBe("Failure");
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(invites).toBe(1);
  expect(h.host.db.peer("X")?.token).toBe("dead");
}, 10_000);

test("PeerBook.recordUpdate ignores stale update states with an older updatedAt stamp", async () => {
  const h = await testHost();
  const newer = {
    canUpdate: true,
    version: "1.0.0",
    status: "installing" as const,
    availableVersion: "1.1.0",
    waitingSessions: 0,
    error: null,
    checkedAt: 1000,
    updatedAt: 2000,
  };
  const older = {
    ...newer,
    status: "ready" as const,
    updatedAt: 1500,
  };
  expect(h.host.peerBook.recordUpdate("B", newer)).toBe(true);
  expect(h.host.peerBook.recordUpdate("B", older)).toBe(false);
  expect(h.host.peerBook.updateOf("B")).toEqual(newer);
});

test("a controlled computer that pairs and then refuses its new token is not tried again at once", async () => {
  const h = await testHost({ outside: { network: { address: () => "http://127.0.0.1:99", port: () => 99 } } });
  const net = createNetwork({ db: h.host.db, environmentId: h.host.environmentId });
  net.join("host", "X", "X", "controlled", null);
  for (const [id, port] of [["X", 5], ["B", 6]] as const)
    h.host.db.upsertPeer({ hostId: id, hostName: id, address: `http://127.0.0.1:${port}`, token: `t${id}`, returnDeviceId: null, lastReachedAt: Date.now(), lastError: null });
  let pairs = 0;
  const p = makePeers(h, {
    request: (method, url) => {
      if (method === "GET") return Effect.succeed({ environmentId: "X", hostName: "X", protocolVersion: 2, machine: "desktop" });
      if (url.endsWith(":6/peer-invite"))
        return Effect.succeed({ hostId: "X", hostName: "X", address: "http://127.0.0.1:5", code: "123456", expiresAt: Date.now() + 60_000 });
      if (url.endsWith(":6/sync/v2"))
        // Answers once the attempt is over, which is when it makes the next sweep.
        return Effect.sleep("50 millis").pipe(Effect.as({ protocolVersion: 2, fromEnvironmentId: "B", fromHostName: "B" }));
      if (url.endsWith("/pair")) return Effect.succeed({ token: `new-${++pairs}`, environmentId: "X", hostName: "X", access: "full" });
      return Effect.fail(failure("unauthorized", new PeerRefusal("unauthorized", 401)));
    },
  });
  await Effect.runPromise(Effect.result(p.syncPeer("X")));
  await expect.poll(() => pairs, { timeout: 3_000 }).toBe(1);
  await new Promise((resolve) => setTimeout(resolve, 500));
  expect(pairs).toBe(1);
}, 10_000);

test("a computer only being linked to may prove itself and nothing more, and an interrupted link leaves no token", async () => {
  const h = await testHost({ outside: { network: { address: () => "http://127.0.0.1:99", port: () => 99 } } });
  h.add({ status: "idle", title: "secret" });
  let given = "";
  const p = makePeers(h, {
    request: (method, _url, _token, body) => {
      if (method === "GET") return Effect.succeed({ environmentId: "X", hostName: "X", protocolVersion: 2, machine: "desktop" });
      given = (body as { peer: { token: string } }).peer.token;
      return Effect.never;
    },
  });
  const link = Effect.runFork(p.link("http://127.0.0.1:5", "123456", "full"));
  await expect.poll(() => given, { timeout: 2_000 }).not.toBe("");
  const caller = h.host.auth.check(given)!;
  for (const path of ["/peer-bridge", "/session-sync/v2", "/peer-code", "/peer-invite", "/peer-update/v2"] as const)
    expect(p.refusal(path, caller)?.status).toBe(403);
  const probe = await Effect.runPromise(p.peer("/sync/v2", caller, { protocolVersion: 2, fromEnvironmentId: "X", fromHostName: "X" }));
  expect(probe).toMatchObject({ status: 200, body: { fromEnvironmentId: h.host.environmentId, threads: [], peers: [], devices: [] } });
  await Effect.runPromise(Fiber.interrupt(link));
  expect(h.host.auth.check(given)).toBeNull();
});

test("removing a phone closes open codes, a restart does not", async () => {
  const h = await testHost();
  const first = makePeers(h);
  h.host.auth.openPairing();
  first.removeClient("phone", "Phone");
  expect(h.host.auth.pairingOpen).toBe(false);
  expect(first.clientRemoved("phone")).toBe(true);
  h.host.auth.openPairing();
  await Effect.runPromise(makePeers(h).sync);
  expect(h.host.auth.pairingOpen).toBe(true);
});

test.each([
  { was: "full", during: "controlled", refused: true },
  { was: "controlled", during: "controlled", refused: true },
  { was: "controlled", during: null, refused: false },
  { was: "full", during: null, refused: false },
] as const)("a hand-typed full code, for a computer that is $was and set to $during while it pairs", async ({ was, during, refused }) => {
  const h = await testHost();
  const net = createNetwork({ db: h.host.db, environmentId: h.host.environmentId });
  net.join("host", "C", "C", was, null);
  const dev = h.host.auth.mintDevice("C");
  const p: PeerService = makePeers(h, {
    // C answers the check of its link back only once the owner has changed it.
    request: () =>
      (during === null ? Effect.void : p.setAccess("C", during)).pipe(
        Effect.mapError((e) => failure(e.message)),
        Effect.as({ protocolVersion: 2, fromEnvironmentId: "C", fromHostName: "C" }),
      ),
  });
  const answer = await Effect.runPromise(
    p.paired({
      deviceId: dev.deviceId,
      replaced: null,
      peer: { environmentId: "C", hostName: "C", address: "http://127.0.0.1:5", token: "tc" },
      host: { environmentId: "C", hostName: "C" },
      access: "full",
      manual: true,
    }),
  );
  expect(answer === null).toBe(!refused);
  expect(net.accessOf("C")).toBe(refused ? "controlled" : "full");
  expect(h.host.auth.check(dev.token) === null).toBe(refused);
});

test("a computer lowered by the very sync it sends is answered without sessions or settings", async () => {
  const h = await testHost();
  const net = createNetwork({ db: h.host.db, environmentId: h.host.environmentId });
  net.join("host", "C", "C", "full", null);
  h.host.db.upsertPeer({ hostId: "D", hostName: "D", address: "http://127.0.0.1:6", token: "td", returnDeviceId: null, lastReachedAt: null, lastError: null });
  const dev = h.host.auth.mintDevice("C");
  h.host.db.setDeviceHost(dev.deviceId, "C");
  const p = makePeers(h);
  const identity = h.host.auth.check(dev.token)!;
  const sync = (network: unknown[]) =>
    Effect.runPromise(p.peer("/sync/v2", identity, { protocolVersion: 2, fromEnvironmentId: "C", fromHostName: "C", network }));
  expect((await sync([])).body).toMatchObject({ peers: [{ hostId: "D" }] });
  const entry = net.get("host", "C")!;
  const lowered = await sync([{ ...entry, access: "controlled", updatedAt: entry.updatedAt + 1, origin: "C" }]);
  expect(net.accessOf("C")).toBe("controlled");
  expect(lowered.body).toMatchObject({ peers: [], threads: [], devices: [] });
});

test.each([
  { gets: "controlled", blocked: false, says: false },
  { gets: "full", blocked: true, says: false },
  { gets: "full", blocked: false, says: true },
] as const)("that this host is let in again is taken from a computer that gets $gets (pairing refused: $blocked): $says", async ({ gets, blocked, says }) => {
  const h = await testHost();
  const net = createNetwork({ db: h.host.db, environmentId: h.host.environmentId });
  net.join("host", "C", "C", gets, null);
  const stamp = Date.now() + 23 * 60 * 60_000;
  const dev = gets === "full" ? h.host.auth.mintDevice("C") : null;
  const p: PeerService = makePeers(h, {
    request: () =>
      (blocked ? p.setAccess("C", "controlled") : Effect.void).pipe(
        Effect.mapError((e) => failure(e.message)),
        Effect.as({ protocolVersion: 2, fromEnvironmentId: "C", fromHostName: "C" }),
      ),
  });
  const answer = await Effect.runPromise(
    p.paired({
      deviceId: dev?.deviceId ?? null,
      replaced: null,
      peer: { environmentId: "C", hostName: "C", address: "http://127.0.0.1:5", token: "tc" },
      host: { environmentId: "C", hostName: "C", stamp },
      access: gets,
      manual: true,
    }),
  );
  expect(answer === null).toBe(!blocked);
  expect(net.get("host", h.host.environmentId)?.updatedAt === stamp).toBe(says);
});

test("an update state, a refusal and an id from another computer are kept only within a limit", async () => {
  const h = await testHost();
  h.host.db.upsertPeer({ hostId: "B", hostName: "B", address: "http://127.0.0.1:1", token: "t", returnDeviceId: null, lastReachedAt: 1, lastError: null });
  const state = { canUpdate: true, version: "x".repeat(100_000), status: "idle", availableVersion: null, waitingSessions: 0, error: null, checkedAt: null };
  const p = makePeers(h, { request: () => Effect.succeed({ ok: true, state }) });
  await Effect.runPromise(p.updatePeer("B", "check"));
  expect(JSON.stringify(p.build()).length).toBeLessThan(50_000);

  await expect(Effect.runPromise(normalizePeerOrigin(`${"a".repeat(300)}.ts.net`))).rejects.toThrow("too long");
  const server = createServer((_request, response) => response.writeHead(500).end(JSON.stringify({ error: "x".repeat(100_000) })));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const refused = await Effect.runPromise(Effect.flip(transport.request("GET", `http://127.0.0.1:${(server.address() as AddressInfo).port}`, null, null)));
  server.close();
  expect(refused.message.length).toBeLessThanOrEqual(500);
});

test("a computer lowered elsewhere at the very stamp it had is not raised by a pairing in progress", async () => {
  const h = await testHost();
  const net = createNetwork({ db: h.host.db, environmentId: h.host.environmentId });
  const entry = net.join("host", "C", "C", "full", null);
  const dev = h.host.auth.mintDevice("C");
  const p = makePeers(h, {
    request: () =>
      Effect.sync(() => {
        net.merge([{ ...entry, access: "controlled", origin: "zzz" }], "zzz");
        return { protocolVersion: 2, fromEnvironmentId: "C", fromHostName: "C" };
      }),
  });
  await Effect.runPromise(
    p.paired({
      deviceId: dev.deviceId, replaced: null, access: "full", manual: true,
      peer: { environmentId: "C", hostName: "C", address: "http://127.0.0.1:5", token: "tc" },
      host: { environmentId: "C", hostName: "C" },
    }),
  );
  expect(net.accessOf("C")).toBe("controlled");
});

test("a server's own payload can be read by a host from before servers were told apart", async () => {
  const h = await testHost();
  h.host.db.upsertPeer({ hostId: "S", hostName: "S", address: "http://127.0.0.1:1", token: "t", returnDeviceId: null, lastReachedAt: 1, lastError: null });
  h.host.peerBook.recordMachine("S", "server");
  expect(makePeers(h).build().peers).toMatchObject([{ hostId: "S", machine: "desktop", server: true }]);
});

/** `during` runs while the other computer, C, still has to answer; then the pairing goes on. */
const pairingWhile = async (
  way: "incoming" | "outgoing",
  access: "full" | "controlled",
  was: "full" | "controlled" | null,
  during: (p: PeerService, h: TestHost) => Effect.Effect<unknown, { readonly message: string }>,
  answer: { readonly fails?: boolean } = {},
) => {
  const h = await testHost();
  const net = createNetwork({ db: h.host.db, environmentId: h.host.environmentId });
  if (was !== null) net.join("host", "C", "C", was, null);
  let done = false;
  const meanwhile = Effect.suspend(() => {
    if (done) return Effect.void;
    done = true;
    return during(p, h).pipe(Effect.mapError((e) => failure(e.message)));
  });
  const p: PeerService = makePeers(h, {
    request: (_method, url) => {
      if (url.endsWith("/.well-known/m4code/host")) return Effect.succeed({ environmentId: "C", hostName: "C", protocolVersion: 2, machine: "desktop", capabilities: [] });
      if (url.endsWith("/pair"))
        return Effect.andThen(meanwhile, answer.fails === true ? Effect.fail(failure("refused")) : Effect.succeed({ token: "tc", hostName: "C", environmentId: "C", access: "full" }));
      return Effect.as(way === "incoming" ? meanwhile : Effect.void, { protocolVersion: 2, fromEnvironmentId: "C", fromHostName: "C" });
    },
  });
  const dev = way === "incoming" && access === "full" ? h.host.auth.mintDevice("C") : null;
  const refused = await Effect.runPromise(
    way === "outgoing"
      ? p.link("http://127.0.0.1:5", "123456", access).pipe(Effect.match({ onFailure: (e): string | null => e.message, onSuccess: () => null }))
      : p.paired({
          deviceId: dev?.deviceId ?? null, replaced: null, access, manual: true,
          peer: { environmentId: "C", hostName: "C", address: "http://127.0.0.1:5", token: "tc" },
          host: { environmentId: "C", hostName: "C" },
        }),
  );
  return { h, net, refused, p };
};
const linkOfC = { hostId: "C", hostName: "C", address: "http://127.0.0.1:5", token: "newer", returnDeviceId: null, lastReachedAt: 1, lastError: null };

test.each([
  ["incoming", "full"], ["incoming", "controlled"], ["outgoing", "full"], ["outgoing", "controlled"],
] as const)("leaving the network while a pairing is under way ends it (%s, %s)", async (way, access) => {
  const { h, net, refused } = await pairingWhile(way, access, null, (p, { host }) => p.unlink(host.environmentId));
  expect(refused).not.toBeNull();
  expect(h.host.db.peers()).toEqual([]);
  expect(net.members()).toEqual([]);
  expect(h.host.db.devices()).toEqual([]);
});

test("leaving the network closes the codes that are open", async () => {
  const h = await testHost();
  h.host.auth.openPairing();
  await Effect.runPromise(makePeers(h).unlink(h.host.environmentId));
  expect(h.host.auth.pairingOpen).toBe(false);
});

test.each(["incoming", "outgoing"] as const)("a computer raised while it is paired as controlled stays raised (%s)", async (way) => {
  const { net, refused } = await pairingWhile(way, "controlled", "controlled", (p) => p.setAccess("C", "full"));
  expect(refused).not.toBeNull();
  expect(net.accessOf("C")).toBe("full");
});

test.each([
  { asks: "full", other: "controlled", refuses: true },
  { asks: "controlled", other: "full", refuses: true },
  { asks: "full", other: "full", refuses: false },
] as const)("a link that lost to another one does not change what that one gave: $asks after $other", async ({ asks, other, refuses }) => {
  const { h, net, refused } = await pairingWhile("outgoing", asks, null, (_p, { host }) =>
    Effect.sync(() => {
      createNetwork({ db: host.db, environmentId: host.environmentId }).join("host", "C", "C", other, null);
      host.db.upsertPeer(linkOfC);
    }), { fails: true });
  expect(refused !== null).toBe(refuses);
  expect(net.accessOf("C")).toBe(other);
  expect(h.host.db.peer("C")?.token).toBe("newer");
});

test("a link that is gone after its first sync is not reported as made", async () => {
  const h = await testHost();
  const p: PeerService = makePeers(h, {
    request: (_method, url) => {
      if (url.endsWith("/host")) return Effect.succeed({ environmentId: "C", hostName: "C", protocolVersion: 2, machine: "desktop", capabilities: [] });
      if (url.endsWith("/pair")) return Effect.succeed({ token: "tc", hostName: "C", environmentId: "C", access: "full" });
      return Effect.andThen(p.unlink("C").pipe(Effect.mapError((e) => failure(e.message))), Effect.fail(failure("off")));
    },
  });
  await expect(Effect.runPromise(p.link("http://127.0.0.1:5", "123456", "full"))).rejects.toThrow();
});

test("a member with no link here is listed as one that cannot be reached, so it can be removed", async () => {
  const h = await testHost();
  const net = createNetwork({ db: h.host.db, environmentId: h.host.environmentId });
  net.join("host", h.host.environmentId, "me", "full", null);
  net.join("host", "C", "Old laptop", "full", null);
  net.join("client", "phone", "Phone", "full", null);
  const p = makePeers(h);
  expect(p.list()).toMatchObject([{ hostId: "C", hostName: "Old laptop", linked: false, reachable: false, access: "full" }]);
  await Effect.runPromise(p.unlink("C"));
  expect(p.list()).toEqual([]);
});
