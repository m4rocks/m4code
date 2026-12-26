import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

import { Effect, Semaphore } from "effect";
import { afterEach, expect, test } from "vite-plus/test";

import type { UpdateState } from "@/protocol/UpdateState";

import { closeTestHosts, testHost } from "../test-host.ts";
import { createPeers, normalizePeerOrigin, PeerRefusal, type PeerTransport } from "./peers.ts";
import { failure, RpcError } from "../base/errors.ts";

afterEach(closeTestHosts);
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
  await Effect.runPromise(
    p.paired({
      deviceId: attacker.deviceId,
      replaced: null,
      peer: { environmentId: "A", hostName: "attacker", address: "http://127.0.0.1:9999", token: "forged" },
    }),
  );
  expect(seen).toEqual(["http://127.0.0.1:1234/sync/v2"]);
  expect(h.host.db.peer("A")).toEqual(old);
  expect(h.host.auth.check(real.token)).not.toBe(null);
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
          const value = body as { code: string; name: string; replaces: string | null; peer: unknown };
          const paired = host.auth.redeem(value.code, value.name, value.replaces);
          if (!("token" in paired)) {
            res.writeHead(403).end();
            return;
          }
          await Effect.runPromise(peers.paired({ deviceId: paired.deviceId, replaced: null, peer: value.peer }));
          res.end(JSON.stringify({ token: paired.token, environmentId: host.environmentId, hostName: host.hostName }));
          return;
        }
        const identity = host.auth.check(req.headers.authorization?.slice(7) ?? "");
        if (identity === null) {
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
    await Effect.runPromise(sa.peers.link(sb.address, code));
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
