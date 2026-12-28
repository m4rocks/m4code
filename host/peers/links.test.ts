import { Effect, Exit, Scope, Semaphore } from "effect";
import { afterEach, expect, test } from "vite-plus/test";

import type { PeerSummary } from "@/protocol/PeerSummary";

import { devicesOf } from "../core/devices.ts";
import { descriptorOf } from "../rpc/host-methods.ts";
import { makeDispatch } from "../rpc/dispatch.ts";
import { serve } from "../server/http.ts";
import { devicesEpoch } from "../store/devices.ts";
import { closeTestHosts, testHost, type TestHost } from "../test-host.ts";
import { setClosed } from "../threads/end.ts";
import { createPeers, type PeerService, transport } from "./peers.ts";
import { createReplication } from "./replication.ts";
import { callPeerBridge, peerForThread, resolveDevice } from "./targets.ts";
import { decodeSync } from "./wire.ts";

/** A test host behind the real server, linked through the real network code. */
interface Served extends TestHost {
  readonly peers: PeerService;
  readonly replicas: ReturnType<typeof createReplication>;
  address: string | null;
  readonly url: string;
  readonly stop: () => Promise<void>;
}

const serving = new Set<Served>();

afterEach(async () => {
  for (const host of serving) await host.stop();
  await closeTestHosts();
});

async function served(name: string): Promise<Served> {
  const made: { address: string | null; peers?: PeerService } = { address: null };
  const h = await testHost({
    outside: { hostName: name, network: { address: () => made.address, port: () => null } },
    extensions: {
      peers: {
        schedulePush: () => made.peers?.schedulePush(),
        recordChange: (path, value) => made.peers?.recordChange(path, value),
      },
    },
  });
  const { host } = h;
  const replicas = createReplication(host, { transport });
  const peers = createPeers(host, {
    lock: Effect.runSync(Semaphore.make(1)),
    targets: [],
    home: () => h.folder,
    syncSkills: () => undefined,
    pullReplicas: replicas.schedulePull,
  });
  made.peers = peers;
  const scope = Effect.runSync(Scope.make());
  const bound = await Effect.runPromise(
    Scope.provide(
      serve(
        {
          db: host.db,
          auth: host.auth,
          events: host.events,
          attachments: host.attachments,
          dispatch: makeDispatch(host.db, new Map()),
          fork: host.fork,
          descriptor: () => descriptorOf(host),
          connected: () => undefined,
          disconnected: () => Effect.void,
          stampOf: peers.stampOf,
          revocations: devicesEpoch,
          paired: peers.paired,
          peer: (path, caller, body) =>
            path === "/session-sync" || path === "/session-sync/v2" ? replicas.peerHttp(caller, body)
            : path === "/peer-bridge" ? Effect.succeed({ status: 200, body: { ok: false, text: `no tool on ${name}` } })
            : peers.peer(path, caller, body),
          image: () => Effect.fail({ message: "none" }),
          endForUpdate: null,
          remoteAccess: () => true,
        },
        { ip: "127.0.0.1", port: 0 },
        false,
      ),
      scope,
    ),
  );
  const url = `http://127.0.0.1:${bound.port}`;
  made.address = url;
  const result: Served = Object.assign(made, h, {
    peers,
    replicas,
    url,
    stop: async () => {
      serving.delete(result);
      await Effect.runPromise(Scope.close(scope, Exit.void));
    },
  });
  serving.add(result);
  return result;
}

const link = (from: Served, to: Served) =>
  Effect.runPromise(from.peers.link(to.url, to.host.auth.openPairing().code, "full"));
const pushAll = (from: Served) => Effect.runPromise(from.peers.sync);
const until = async (what: () => boolean) => {
  await expect.poll(what, { timeout: 5_000, interval: 20 }).toBe(true);
};
const holds = (host: Served, token: string) => host.host.auth.check(token) !== null;
/** The token each side of a link calls the other with. */
const tokens = (a: Served, b: Served) => [a.host.db.peer(b.host.environmentId)!.token, b.host.db.peer(a.host.environmentId)!.token] as const;
const sessionsAt = (list: readonly PeerSummary[], host: Served) =>
  list.find((p) => p.hostId === host.host.environmentId)?.threads.map((t) => t.title);

test("three desktops: links go both ways, settings and sessions travel on, and one brokers an invite to another", async () => {
  const [a, b, c] = [await served("A"), await served("B"), await served("C")];
  await link(a, b);
  expect(b.host.db.peer(a.host.environmentId)).toMatchObject({ address: a.url, hostName: "A" });
  await link(b, c);
  expect(c.host.db.peer(b.host.environmentId)).not.toBeNull();

  a.add({ id: "a-1", title: "On A", lastActivity: 20 });
  a.add({ id: "a-2", title: "Closed", lastActivity: 10 });
  a.host.db.setStamp("a-2", "closed", 1);
  a.add({ id: "a-3", title: "Subagent", lastActivity: 30, parentId: "a-1" });

  a.host.settings.set([["client.theme", "dark"], ["auto_compact_k", 77], ["shell", "/bin/fish"]], true);
  await pushAll(a);
  await until(() => c.host.settings.current.auto_compact_k === 77);
  expect(c.host.settings.value).toMatchObject({ client: { theme: "dark" } });
  expect(b.host.settings.current.shell ?? null).toBeNull();
  expect(c.host.settings.current.shell ?? null).toBeNull();

  await pushAll(b);
  // Mesh links full desktops automatically once one is discovered through a linked peer.
  await until(() => a.peers.list().find((p) => p.hostId === c.host.environmentId)?.linked === true);
  const invite = await Effect.runPromise(a.peers.invite(c.host.environmentId, true));
  expect(invite).toMatchObject({ hostId: c.host.environmentId, address: c.url });
  const redeemed = c.host.auth.redeem(invite.code, "Web Client", null);
  expect("token" in redeemed && holds(c, redeemed.token)).toBe(true);

  // Subagents stay off the list; closed sessions are on it.
  expect(sessionsAt(b.peers.list(), a)).toEqual(["On A", "Closed"]);
  await pushAll(b);
  expect(sessionsAt(c.peers.list(), a)).toEqual(["On A", "Closed"]);
}, 30_000);

test("closed sessions sync with peers and clear when reopened", async () => {
  const [a, b] = [await served("A"), await served("B")];
  await link(a, b);
  a.add({ id: "t-closed", title: "Closed before sync" });
  expect(setClosed(a.host, "t-closed", true)).toBeNull();
  await pushAll(a);
  const atB = () => b.peers.list().find((p) => p.hostId === a.host.environmentId)?.threads.find((t) => t.id === "t-closed");
  await until(() => atB()?.closedAt != null);
  expect(setClosed(a.host, "t-closed", false)).toBeNull();
  await pushAll(a);
  await until(() => atB() !== undefined && atB()!.closedAt == null);
  expect(atB()).toMatchObject({ id: "t-closed", closedAt: null });
}, 30_000);

test("linking again replaces both tokens, and unlinking from the other side revokes them", async () => {
  const [a, b] = [await served("A"), await served("B")];
  await link(a, b);
  const [firstA, firstB] = tokens(a, b);
  await link(a, b);
  const [nowA, nowB] = tokens(a, b);
  expect([holds(b, firstA), holds(a, firstB), holds(b, nowA), holds(a, nowB)]).toEqual([false, false, true, true]);

  await Effect.runPromise(b.peers.unlink(a.host.environmentId));
  expect(holds(b, nowA)).toBe(false);
  await until(() => !holds(a, nowB));
  expect(a.host.db.peers()).toEqual([]);
}, 30_000);

test("two desktops linking to each other at once end with a working link both ways", async () => {
  const [a, b] = [await served("A"), await served("B")];
  await Promise.all([link(a, b), link(b, a)]);
  const atA = a.host.db.peer(b.host.environmentId);
  const atB = b.host.db.peer(a.host.environmentId);
  expect(atA).not.toBeNull();
  expect(atB).not.toBeNull();
  expect(a.host.auth.check(atB!.token)?.device).toBe(atA!.returnDeviceId);
  expect(b.host.auth.check(atA!.token)?.device).toBe(atB!.returnDeviceId);
  expect(atA!.returnDeviceId).not.toBeNull();
  expect(atB!.returnDeviceId).not.toBeNull();
}, 30_000);

test("linking again without an address to give replaces the old token and still unlinks", async () => {
  const [a, b] = [await served("A"), await served("B")];
  await link(a, b);
  const [first] = tokens(a, b);
  a.address = null;
  await link(a, b);
  const [now] = tokens(a, b);
  expect(holds(b, first)).toBe(false);
  expect(b.host.db.devices().filter((device) => device.name.startsWith("Peer ·"))).toHaveLength(1);

  await Effect.runPromise(a.peers.unlink(b.host.environmentId));
  await until(() => !holds(b, now));
  expect(b.host.db.peer(a.host.environmentId)).toBeNull();
}, 30_000);

test("a session's history stays readable after the desktop it is on goes away", async () => {
  const [a, b] = [await served("A"), await served("B")];
  await link(a, b);
  b.add({ id: "portable" });
  b.host.db.saveEntries("portable", [[0, { User: "portable history 👋" }]], 1);
  const version = b.host.db.prepare("SELECT content FROM session_versions WHERE id='portable'").get()!["content"];
  const mine = async () => (await Effect.runPromise(a.replicas.inventory({}))).rows.find((row) => row.id === "portable");
  await expect.poll(async () => {
    await Effect.runPromise(a.peers.syncPeer(b.host.environmentId));
    return (await mine())?.checkpoint?.version;
  }, { timeout: 5_000 }).toBe(version);
  await b.stop();
  const block = await Effect.runPromise(a.replicas.block((await mine())!.checkpoint!.blocks[0]!));
  expect(block).toContain("portable history 👋");
}, 30_000);

test("clients hear that a desktop came back, and hear only once that it is away", async () => {
  const [a, b] = [await served("A"), await served("B")];
  await link(a, b);
  const news = () => a.events.splice(0).filter((event) => event.type === "peers");
  await b.stop();
  news();
  const sync = () => Effect.runPromise(Effect.exit(a.peers.syncPeer(b.host.environmentId)));
  await sync();
  expect(news()).toHaveLength(1);
  expect(a.peers.list()[0]).toMatchObject({ reachable: false, lastError: expect.stringContaining("Could not reach") });
  await sync();
  expect(news()).toHaveLength(0);

  const peer = a.host.db.peer(b.host.environmentId)!;
  const answers = createPeers(a.host, {
    lock: Effect.runSync(Semaphore.make(1)),
    targets: [],
    home: () => null,
    syncSkills: () => undefined,
    transport: { request: () => Effect.succeed({ protocolVersion: 2, fromEnvironmentId: peer.hostId, fromHostName: "B" }) },
  });
  await Effect.runPromise(answers.syncPeer(peer.hostId));
  expect(news().length).toBeGreaterThan(0);
  expect(answers.list()[0]).toMatchObject({ reachable: true, lastError: null });

  // A reachable peer that moves to a new address is news once; staying there is not.
  const moved = createPeers(a.host, {
    lock: Effect.runSync(Semaphore.make(1)),
    targets: [],
    home: () => null,
    syncSkills: () => undefined,
    transport: {
      request: () =>
        Effect.succeed({ protocolVersion: 2, fromEnvironmentId: peer.hostId, fromHostName: "B", fromAddress: "http://100.64.0.7:50001" }),
    },
  });
  await Effect.runPromise(moved.syncPeer(peer.hostId));
  expect(news()).toHaveLength(1);
  expect(moved.list()[0]).toMatchObject({ address: "http://100.64.0.7:50001" });
  await Effect.runPromise(moved.syncPeer(peer.hostId));
  expect(news()).toHaveLength(0);
}, 30_000);

test("unlinking takes that desktop's window along, and leaves the window of another one with its name", async () => {
  const a = await served("A");
  const window = (asker: string | null) => {
    const redeemed = a.host.auth.redeem(a.host.auth.openInvite(asker)!.code, "m4code Desktop (Twin)", null);
    if (!("token" in redeemed)) throw new Error("not paired");
    return redeemed.token;
  };
  const [b, c, unknown] = [window("b"), window("c"), window(null)];
  const peerDevice = a.host.auth.mintDevice("Peer · Bravo");
  const phone = a.host.auth.mintDevice("Safari on iPhone");
  for (const [n, id] of ["b", "c"].entries()) {
    a.host.db.upsertPeer({
      hostId: id,
      hostName: "Twin",
      address: `http://127.0.0.1:${n + 1}`,
      token: "t",
      returnDeviceId: id === "b" ? peerDevice.deviceId : null,
      lastReachedAt: null,
      lastError: null,
    });
  }
  await Effect.runPromise(a.peers.unlink("b"));
  expect([holds(a, b), holds(a, c), holds(a, unknown)]).toEqual([false, true, false]);
  expect([holds(a, peerDevice.token), holds(a, phone.token), a.host.db.peer("b")]).toEqual([false, true, null]);
});

test("a tool call finds its desktop by name, id or session, and says why it cannot", async () => {
  const [a, b, c] = [await served("A"), await served("B"), await served("C")];
  await link(a, b);
  await link(b, c);
  b.add({ id: "b-1" });
  await pushAll(b);
  // A and C link by themselves once B has told them of each other.
  await until(() => a.host.db.peer(c.host.environmentId) !== null);
  const device = (wanted: string | null) => Effect.runPromise(Effect.match(resolveDevice(a.host, wanted), { onFailure: (e) => e.message, onSuccess: (p) => p?.hostName ?? null }));
  expect(await device(null)).toBeNull();
  expect(await device(" This ")).toBeNull();
  expect(await device("a")).toBeNull();
  expect(await device("b")).toBe("B");
  expect(await device(b.host.environmentId)).toBe("B");
  expect(await device("C")).toBe("C");
  a.host.peerBook.recordDiscovered({
    hostId: "D",
    hostName: "D",
    address: "http://127.0.0.1:9",
    viaHostId: b.host.environmentId,
    reachable: false,
  });
  expect(await device("D")).toContain("visible through another peer");
  expect(await device("Z")).toBe("No device “Z”. Available devices: A, B, C.");
  expect(peerForThread(a.host, "b-1")?.hostName).toBe("B");
  expect(peerForThread(a.host, "nowhere")).toBeNull();

  const peer = a.host.db.peer(b.host.environmentId)!;
  const ask = (to: typeof peer) => Effect.runPromise(Effect.flip(callPeerBridge(transport, to, {}, 2_000))).then((e) => e.message);
  expect(await ask(peer)).toBe("no tool on B");
  expect(await ask({ ...peer, token: "wrong" })).toBe("Device “B” refused the request: This device is not paired, or its pairing was revoked.");
  await b.stop();
  expect(await ask(peer)).toMatch(/^Could not reach device “B”: /);
}, 30_000);

test("what one desktop sends reads back the same on the other", async () => {
  const a = await served("A");
  a.add({ id: "s", title: "Session", model: "m", costUsd: 1.5, tokens: 7 });
  a.host.auth.mintDevice("phone");
  a.peers.recordChange("scale", 125);
  const sent = JSON.parse(JSON.stringify(a.peers.build())) as ReturnType<typeof a.peers.build>;
  expect(decodeSync(sent)).toEqual(sent);
  expect(sent.threads[0]).toMatchObject({ tokens: 0, costUsd: null, context: null });
  expect(sent.devices).toEqual(JSON.parse(JSON.stringify(devicesOf(a.host, null))));
});

test("incoming peer sync triggers replica pull and live thread status changes push within ~1 s", async () => {
  const [a, b] = [await served("A"), await served("B")];
  a.add({ id: "a-seed", title: "Seed on A", status: "idle" });
  await link(a, b);
  // Wait for the initial pairing + full replica pull (including checkpoint) of a-seed to finish before testing live push.
  await expect
    .poll(
      async () => (await Effect.runPromise(b.replicas.inventory({}))).rows.find((r) => r.id === "a-seed")?.checkpoint !== undefined,
      { timeout: 5_000, interval: 20 },
    )
    .toBe(true);
  await pushAll(a);
  b.events.length = 0;

  const scope = Effect.runSync(Scope.make());
  try {
    await Effect.runPromise(Scope.provide(a.peers.start, scope));
    a.add({ id: "a-live", title: "Live on A", status: "working" });
    a.host.live.publishRow("a-live");

    // Debounced push from A -> B's /sync/v2 -> B pulls A's replica and publishes `replicasChanged`.
    await until(() => b.events.some((e) => e.type === "replicasChanged"));
    const inv = await Effect.runPromise(b.replicas.inventory({}));
    expect(inv.rows.some((r) => r.hostId === a.host.environmentId && r.id === "a-live")).toBe(true);
  } finally {
    await Effect.runPromise(Scope.close(scope, Exit.void));
  }
});
