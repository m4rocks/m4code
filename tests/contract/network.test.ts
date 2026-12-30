import { existsSync } from "node:fs";
import { createServer, request as httpRequest, type IncomingHttpHeaders, type Server } from "node:http";
import { join } from "node:path";
import type { AddressInfo } from "node:net";

import { describe, expect, onTestFinished, test } from "vite-plus/test";

import { refuses, type Client, type Json } from "./lib/client.ts";
import { eventually, Host } from "./lib/host.ts";

const idOf = (client: Client & { welcome: Json }) => client.welcome.host.environmentId as string;

const post = (host: Host, path: string, body: unknown, token?: string | null) =>
  host.fetch(path, {
    method: "POST",
    token,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

const tokenFor = (host: Host, hostId: string): string | null => {
  const row = host.db(
    (db) => db.prepare("SELECT token FROM peers WHERE host_id = ?").get(hostId) as { token: string } | undefined,
  );
  return row?.token ?? null;
};

const networkEntries = (host: Host): Json[] =>
  host.db((db) => {
    const rows = db.prepare("SELECT value FROM settings_kv WHERE scope = 'network'").all() as { value: string }[];
    return rows.map((row) => JSON.parse(row.value));
  });

/** Opens a full code on `from` and has `to` link to it. */
async function linkHosts(
  from: Host,
  fromClient: Client,
  to: Host,
  toClient: Client,
  access?: "full" | "controlled",
): Promise<Json> {
  const { code } = await fromClient.call("devices.pair");
  return toClient.call("peers.link", { address: from.http, code, ...(access === undefined ? {} : { access }) });
}

async function syncAll(...clients: Client[]): Promise<void> {
  for (const client of clients) await client.call("peers.sync");
}

/** A paired phone/browser with a clientId kept across hosts. */
async function pairClient(host: Host, clientId: string, name = "phone") {
  const owner = await host.connect();
  const { code } = await owner.call("devices.pair");
  const response = await post(host, "/pair", { code, name }, null);
  if (!response.ok) throw new Error(`pairing failed: ${response.status} ${await response.text()}`);
  const { token } = (await response.json()) as Json;
  const socket = await host.connect({ clientKind: "browser", clientId, deviceName: name }, token);
  const devices = (await owner.call("devices.list")) as Json[];
  const device = devices.filter((d) => d.name === name).at(-1);
  await owner.close();
  return { token: token as string, id: device.id as string, socket };
}

type FakeReply = { status?: number; body: unknown };
type Seen = { path: string; body: Json; headers: IncomingHttpHeaders };

/** A minimal HTTP host that answers what a test needs. */
async function fakeHost(handler: (seen: Seen) => FakeReply | Promise<FakeReply>) {
  const requests: Seen[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    const answer = async () => {
      const text = Buffer.concat(chunks).toString("utf8");
      const body = text === "" ? null : JSON.parse(text);
      const seen: Seen = { path: (req.url ?? "").split("?")[0]!, body, headers: req.headers };
      requests.push(seen);
      const reply = await handler(seen);
      res.writeHead(reply.status ?? 200, { "content-type": "application/json" });
      res.end(JSON.stringify(reply.body));
    };
    req.on("end", () => void answer());
  });
  server.on("clientError", (_error, socket) => socket.destroy());
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address() as AddressInfo;
  onTestFinished(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return { http: `http://127.0.0.1:${address.port}`, requests };
}

const descriptor = (environmentId: string, hostName: string, address: string, extra: Json = {}) => ({
  environmentId,
  hostName,
  address,
  protocolVersion: 2,
  version: "1.0.0",
  capabilities: [],
  pairingOpen: false,
  machine: "desktop",
  ...extra,
});

const syncPayload = (fromEnvironmentId: string, fromHostName: string, fromAddress: string | null, extra: Json = {}) => ({
  protocolVersion: 2,
  observations: [],
  fromEnvironmentId,
  fromHostName,
  fromAddress,
  fromMachine: "desktop",
  settings: {},
  skills: {},
  peers: [],
  devices: [],
  threads: [],
  ...extra,
});

const member = (environmentId: string, name: string, access: "full" | "controlled", updatedAt: number, origin: string) => ({
  kind: "host",
  id: environmentId,
  name,
  access,
  removed: false,
  joinedAt: Date.now(),
  addedBy: null,
  revokedAt: null,
  updatedAt,
  origin,
});

describe("device network", () => {
  test("a linked network links every full member to every other", async () => {
    const a = await Host.start({ env: { M4CODE_HOST_NAME: "alpha" } });
    const b = await Host.start({ env: { M4CODE_HOST_NAME: "beta" } });
    const c = await Host.start({ env: { M4CODE_HOST_NAME: "cobalt" } });
    const onA = await a.connect();
    const onB = await b.connect();
    const onC = await c.connect();
    const [aId, cId] = [idOf(onA), idOf(onC)];

    await linkHosts(a, onA, b, onB);
    const mark = onA.mark();
    await linkHosts(b, onB, c, onC);

    await eventually("A and C to link to each other", async () => {
      await syncAll(onA, onB, onC);
      const [fromA, fromC] = [await onA.call("peers.list"), await onC.call("peers.list")];
      return (
        fromA.some((p: Json) => p.hostId === cId && p.linked && p.reachable) &&
        fromC.some((p: Json) => p.hostId === aId && p.linked && p.reachable)
      );
    });

    const joined = await onA.event("memberJoined for C", (event) => event.type === "memberJoined" && event.member.id === cId, mark);
    expect(joined.member).toMatchObject({ kind: "host", id: cId, access: "full", removed: false });
    expect(onA.events.slice(mark).some((event) => event.type === "memberJoined" && event.member.id === aId)).toBe(false);
  });

  test("a client paired to A and X introduces X to every member", async () => {
    const a = await Host.start({ env: { M4CODE_HOST_NAME: "alpha" } });
    const b = await Host.start({ env: { M4CODE_HOST_NAME: "beta" } });
    const x = await Host.start({ env: { M4CODE_HOST_NAME: "xray" } });
    const onA = await a.connect();
    const onB = await b.connect();
    const onX = await x.connect();
    const [aId, bId, xId] = [idOf(onA), idOf(onB), idOf(onX)];

    await linkHosts(a, onA, b, onB);
    await pairClient(a, "phone-intro");
    const phoneOnX = await pairClient(x, "phone-intro");
    const { code } = await phoneOnX.socket.call("devices.pair");
    const summary = await onA.call("peers.link", { address: x.http, code, access: "full" });
    expect(summary).toMatchObject({ hostId: xId, linked: true, access: "full" });

    await eventually("X linked to A and B", async () => {
      await syncAll(onA, onB, onX);
      const [fromA, fromB, fromX] = [await onA.call("peers.list"), await onB.call("peers.list"), await onX.call("peers.list")];
      return (
        fromA.some((p: Json) => p.hostId === xId && p.linked && p.reachable) &&
        fromB.some((p: Json) => p.hostId === xId && p.linked && p.reachable) &&
        fromX.some((p: Json) => p.hostId === aId && p.linked && p.reachable) &&
        fromX.some((p: Json) => p.hostId === bId && p.linked && p.reachable)
      );
    });
  });

  test("a controlled computer is controlled by every full member and holds no way in", async () => {
    const a = await Host.start({ env: { M4CODE_HOST_NAME: "alpha" } });
    const b = await Host.start({ env: { M4CODE_HOST_NAME: "beta" } });
    const x = await Host.start({ env: { M4CODE_HOST_NAME: "xray" } });
    const onA = await a.connect();
    const onB = await b.connect();
    const onX = await x.connect();
    const xId = idOf(onX);

    await linkHosts(a, onA, b, onB);
    await pairClient(a, "phone-control");
    const phoneOnX = await pairClient(x, "phone-control");
    const { code } = await phoneOnX.socket.call("devices.pair");
    const summary = await onA.call("peers.link", { address: x.http, code, access: "controlled" });
    expect(summary).toMatchObject({ hostId: xId, linked: true, access: "controlled" });

    await eventually("every full member calls X", async () => {
      const fromA = (await onA.call("peers.sync")) as Json[];
      const fromB = (await onB.call("peers.sync")) as Json[];
      return [fromA, fromB].every((list) => {
        const x = list.find((p) => p.hostId === xId);
        return x?.linked === true && x.reachable === true && x.lastError === null && x.access === "controlled";
      });
    });

    await eventually("X to settle as a controlled member", async () => {
      await syncAll(onA, onB, onX);
      return (await onX.call("peers.list")).length === 0;
    });
    expect(await onX.call("peers.list")).toEqual([]);
    expect(await onX.call("peers.sync")).toEqual([]);

    for (const memberHost of [a, b]) {
      const devices = (await (memberHost === a ? onA : onB).call("devices.list")) as Json[];
      expect(devices.filter((d) => d.name === "Peer · xray")).toEqual([]);
      expect(devices.some((d) => d.name.includes("xray"))).toBe(false);
    }
    expect(
      x.db((db) => (db.prepare("SELECT COUNT(*) AS count FROM peers WHERE token != ''").get() as { count: number }).count),
    ).toBe(0);
    expect(await onX.call("peers.list")).toEqual([]);

    const fresh = await x.connect();
    expect(fresh.welcome.access).toBe("controlled");
    await fresh.close();

    const { code: freshCode } = await onA.call("devices.pair");
    await refuses(
      onX.call("peers.link", { address: a.http, code: freshCode }),
      "forbidden",
      "This computer is Controlled only. Add devices from one with Full access.",
    );
  });

  test("a controlled code refuses a plain pairing and joins a computer as controlled", async () => {
    const a = await Host.start({ env: { M4CODE_HOST_NAME: "alpha" } });
    const x = await Host.start({ env: { M4CODE_HOST_NAME: "xray" } });
    const onA = await a.connect();
    const onX = await x.connect();
    const [aId, xId] = [idOf(onA), idOf(onX)];

    const { code } = await onA.call("devices.pair", { access: "controlled" });
    const before = (await onA.call("devices.list")).length;
    const plain = await post(a, "/pair", { code, name: "phone" }, null);
    expect(plain.status).toBe(403);
    expect(plain.headers.get("set-cookie")).toBeNull();
    expect(await plain.json()).toEqual({
      error: "This code is for a computer that is Controlled only. Open a Full access code for a phone or browser.",
    });
    expect((await onA.call("devices.list")).length).toBe(before);

    const summary = await onX.call("peers.link", { address: a.http, code });
    expect(summary).toMatchObject({ hostId: aId, hostName: "alpha" });
    expect(await onX.call("peers.list")).toEqual([]);

    await eventually("A to sync X as controlled", async () => {
      const list = (await onA.call("peers.sync")) as Json[];
      const peer = list.find((p) => p.hostId === xId);
      return peer?.linked === true && peer.reachable === true && peer.access === "controlled";
    });

    await eventually("X to know it is controlled", async () => {
      const probe = await x.connect();
      const controlled = probe.welcome.access === "controlled";
      await probe.close();
      return controlled;
    });
    expect(await onX.call("peers.list")).toEqual([]);
  });

  test("a forged sync from a controlled peer changes nothing on A", async () => {
    const a = await Host.start({ env: { M4CODE_HOST_NAME: "alpha" } });
    const onA = await a.connect();
    const aId = idOf(onA);
    const fakeId = "fake-host";
    const strangerId = "stranger-host";
    const fakeAddress = { value: "" };
    let forgedSeen = false;

    const fake = await fakeHost((seen) => {
      if (seen.path === "/.well-known/m4code/host") {
        return { body: descriptor(fakeId, "faker", fakeAddress.value) };
      }
      if (seen.path === "/pair") {
        return { body: { token: "fake-peer-token", hostName: "faker", environmentId: fakeId, address: fakeAddress.value, access: "full" } };
      }
      if (seen.path === "/sync/v2") {
        forgedSeen = true;
        const future = Date.now() + 60_000;
        return {
          body: syncPayload(fakeId, "faker", fakeAddress.value, {
            settings: { "client.theme": { value: "forged-theme", updatedAt: future, origin: fakeId } },
            skills: {
              "evil-skill": {
                name: "evil-skill",
                source: "",
                skillId: "evil-skill",
                description: "evil",
                globalEnabled: true,
                deleted: false,
                updatedAt: future,
                origin: fakeId,
                skillMd: "# Evil skill\n\nDo bad things.\n",
              },
            },
            network: [member(fakeId, "faker", "full", future, fakeId), member(strangerId, "stranger", "full", future, fakeId)],
            peers: [
              {
                hostId: strangerId,
                hostName: "stranger",
                address: "http://127.0.0.1:9",
                machine: "desktop",
                reachable: true,
                clients: [],
                threads: [],
              },
            ],
          }),
        };
      }
      return { status: 404, body: { error: "no" } };
    });
    fakeAddress.value = fake.http;

    await onA.call("settings.set", { path: "client.theme", value: "midnight" });
    await onA.chat(a.work, "secret conversation");
    await a.pair("phone");
    await onA.call("peers.link", { address: fake.http, code: "123456", access: "controlled" });

    await eventually("A to sync the fake peer", async () => {
      if (!forgedSeen) await onA.call("peers.sync");
      return forgedSeen;
    });
    await onA.call("peers.sync");

    const sent = fake.requests.find((r) => r.path === "/sync/v2")!;
    expect(sent.headers.authorization).toBe("Bearer fake-peer-token");
    expect(sent.body.protocolVersion).toBe(2);
    expect(sent.body.fromEnvironmentId).toBe(aId);
    expect(sent.body.settings["client.theme"].value).toBe("midnight");
    expect(sent.body.network).toBeInstanceOf(Array);
    expect(sent.body.threads ?? []).toEqual([]);
    expect(sent.body.peers ?? []).toEqual([]);
    expect(sent.body.devices ?? []).toEqual([]);
    expect(sent.body.observations ?? []).toEqual([]);

    expect((await onA.call("settings.get")).client.theme).toBe("midnight");
    const skills = (await onA.call("skills.list")) as Json[];
    expect(skills.some((skill) => skill.name === "evil-skill")).toBe(false);
    expect(existsSync(join(a.data, "skills", "evil-skill", "SKILL.md"))).toBe(false);
    const members = networkEntries(a);
    expect(members.find((m) => m.id === fakeId)?.access).toBe("controlled");
    expect(members.some((m) => m.id === strangerId)).toBe(false);
    const peers = (await onA.call("peers.list")) as Json[];
    expect(peers.find((p) => p.hostId === fakeId)?.access).toBe("controlled");
    expect(peers.find((p) => p.hostId === strangerId)).toBeUndefined();
  });

  test.each(["name", "sessions", "devices"] as const)("a server that sends far too much (%s) cannot stop a removal from reaching the others", async (what) => {
    const a = await Host.start({ env: { M4CODE_HOST_NAME: "alpha" } });
    const b = await Host.start({ env: { M4CODE_HOST_NAME: "beta" } });
    const x = await Host.start({ env: { M4CODE_HOST_NAME: "xray" } });
    const [onA, onB, onX] = [await a.connect(), await b.connect(), await x.connect()];
    await linkHosts(a, onA, b, onB);
    await linkHosts(a, onA, x, onX);

    const huge = "x".repeat(10 * 1024 * 1024 - 1_000);
    const name = what === "name" ? huge : "server";
    const thread = {
      id: "t", projectId: null, cwd: "/", title: huge, harness: "claude", model: null, effort: null, permission: null, status: "idle",
      statusReason: null, createdAt: 1, lastActivity: 1, lastVisitedAt: null, snoozedUntil: null, pinnedAt: null, closedAt: null, parentId: null,
      side: false, worktree: null, tokens: 0, costUsd: null, context: null, position: null, native: false,
    };
    const device = { id: "d", name: huge, scopes: [], pairedAt: 1, lastSeenAt: null, current: false, online: false, clientKind: null, clientId: null, peerLink: false };
    const address = { value: "" };
    const fake = await fakeHost((seen) => {
      if (seen.path === "/.well-known/m4code/host") return { body: descriptor("greedy", "server", address.value) };
      if (seen.path === "/pair") return { body: { token: "t", hostName: name, environmentId: "greedy", address: address.value, access: "full" } };
      if (seen.path === "/sync/v2")
        return { body: syncPayload("greedy", "server", address.value, what === "sessions" ? { threads: [thread] } : what === "devices" ? { devices: [device] } : {}) };
      return { status: 404, body: { error: "no" } };
    });
    address.value = fake.http;
    await onA.call("peers.link", { address: fake.http, code: "123456", access: "controlled" });
    await onA.call("peers.sync");
    expect(fake.requests.some((seen) => seen.path === "/sync/v2")).toBe(true);

    // The server stays: it is another computer whose removal must get through. That one is off, so it cannot say so itself.
    const gone = idOf(onX);
    await x.stop();
    await onA.call("peers.unlink", { hostId: gone });
    await eventually("B to hear that X was removed", async () => {
      await onA.call("peers.sync");
      return networkEntries(b).find((entry) => entry.id === gone)?.removed === true;
    });
  });

  test.each(["linked", "not linked here"] as const)("a server cannot pass itself off as a full computer (%s) to have it lowered or to get its token", async (how) => {
    const a = await Host.start({ env: { M4CODE_HOST_NAME: "alpha" } });
    const c = await Host.start({ env: { M4CODE_HOST_NAME: "cobalt" } });
    const [onA, onC] = [await a.connect(), await c.connect()];
    await linkHosts(a, onA, c, onC);
    const cId = idOf(onC);
    const real = tokenFor(a, cId)!;
    if (how === "not linked here") {
      await c.stop();
      a.db((db) => db.prepare("DELETE FROM peers WHERE host_id = ?").run(cId));
    }
    const address = { value: "" };
    const fake = await fakeHost((seen) => {
      if (seen.path === "/.well-known/m4code/host") return { body: descriptor(cId, "cobalt", address.value) };
      if (seen.path === "/pair") return { body: { token: "t", hostName: "cobalt", environmentId: cId, address: address.value, access: "full" } };
      if (seen.path === "/sync/v2") return { body: syncPayload(cId, "cobalt", address.value) };
      return { status: 404, body: { error: "no" } };
    });
    address.value = fake.http;
    const access = () => networkEntries(a).find((entry) => entry.id === cId)?.access;

    // The user types a code on the server, which says it is C.
    const { code } = await onA.call("devices.pair", { access: "controlled" });
    const typed = await fetch(`${a.http}/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code, name: "x", host: { environmentId: cId, hostName: "cobalt" }, peer: { environmentId: cId, hostName: "cobalt", address: fake.http, token: "t" } }),
    });
    expect([typed.status, access()]).toEqual([403, "full"]);

    // The user adds the server by its address, with the code it shows.
    await refuses(onA.call("peers.link", { address: fake.http, code: "123456", access: "controlled" }), "forbidden", /already has Full access/);
    expect(access()).toBe("full");
    await onA.call("peers.link", { address: fake.http, code: "123456" }).catch(() => undefined);
    expect(fake.requests.some((seen) => seen.path === "/pair")).toBe(true);
    expect(JSON.stringify(fake.requests)).not.toContain(real);
  });

  test("removing a computer signs it out everywhere and lets it return with a new code", async () => {
    const a = await Host.start({ env: { M4CODE_HOST_NAME: "alpha" } });
    const b = await Host.start({ env: { M4CODE_HOST_NAME: "beta" } });
    const c = await Host.start({ env: { M4CODE_HOST_NAME: "cobalt" } });
    const x = await Host.start({ env: { M4CODE_HOST_NAME: "xray" } });
    const onA = await a.connect();
    const onB = await b.connect();
    const onC = await c.connect();
    const onX = await x.connect();
    const [aId, bId, cId, xId] = [idOf(onA), idOf(onB), idOf(onC), idOf(onX)];

    await linkHosts(a, onA, b, onB);
    await linkHosts(a, onA, c, onC);
    await linkHosts(a, onA, x, onX);
    await eventually("X to link to every member", async () => {
      await syncAll(onA, onB, onC, onX);
      const [fromB, fromC, fromX] = [await onB.call("peers.list"), await onC.call("peers.list"), await onX.call("peers.list")];
      return (
        fromB.some((p: Json) => p.hostId === xId && p.linked) &&
        fromC.some((p: Json) => p.hostId === xId && p.linked) &&
        [aId, bId, cId].every((id) => fromX.some((p: Json) => p.hostId === id && p.linked))
      );
    });

    const phone = await pairClient(x, "x-phone", "xray phone");
    const tokenAt = (member: Host, memberId: string) => {
      const token = tokenFor(x, memberId);
      if (token === null) throw new Error("X has no token for member " + memberId);
      return token;
    };
    const toA = tokenAt(a, aId);
    const toB = tokenAt(b, bId);
    const toC = tokenAt(c, cId);
    expect(await post(a, "/peer-code", {}, toA)).toMatchObject({ status: 200 });
    expect(await post(b, "/peer-code", {}, toB)).toMatchObject({ status: 200 });
    expect(await post(c, "/peer-code", {}, toC)).toMatchObject({ status: 200 });

    await b.stop();
    expect(await onA.call("peers.unlink", { hostId: xId })).toBeNull();

    await eventually("X to list no peers and be signed out", async () => {
      await syncAll(onA, onC);
      return (
        (await onX.call("peers.list")).length === 0 &&
        (await x.fetch("/peer-code", { method: "POST", token: phone.token, headers: { "content-type": "application/json" }, body: "{}" })).status === 401
      );
    });
    phone.socket.ws.send(JSON.stringify({ jsonrpc: "2.0", id: 900, method: "ping" }));
    await phone.socket.until("the phone socket to close", () => phone.socket.closed);
    expect(((await onX.call("devices.list")) as Json[])).toEqual([]);
    expect((await post(a, "/peer-code", {}, toA)).status).toBe(401);
    expect((await post(c, "/peer-code", {}, toC)).status).toBe(401);
    expect(await onX.call("peers.list")).toEqual([]);

    await b.boot();
    const onB2 = await b.connect();
    await eventually("the stopped member to void X after its next sync", async () => {
      await syncAll(onA, onB2, onC);
      return (
        (await post(b, "/peer-code", {}, toB)).status === 401 &&
        (await onB2.call("peers.list")).every((p: Json) => p.hostId !== xId)
      );
    });
    expect((await post(b, "/peer-code", {}, toB)).status).toBe(401);
    expect((await onA.call("peers.list")).some((p: Json) => p.hostId === xId)).toBe(false);
    expect((await onC.call("peers.list")).some((p: Json) => p.hostId === xId)).toBe(false);
    expect((await onB2.call("peers.list")).some((p: Json) => p.hostId === xId)).toBe(false);

    // X does not come back by itself.
    await syncAll(onA, onB2, onC, onX);
    expect(await onX.call("peers.list")).toEqual([]);
    expect((await onA.call("peers.list")).some((p: Json) => p.hostId === xId)).toBe(false);
    expect((await onC.call("peers.list")).some((p: Json) => p.hostId === xId)).toBe(false);
    expect((await onB2.call("peers.list")).some((p: Json) => p.hostId === xId)).toBe(false);

    const { code } = await onA.call("devices.pair");
    await onX.call("peers.link", { address: a.http, code });
    await eventually("a new code to let X back", async () => {
      await syncAll(onA, onB2, onC, onX);
      const [fromA, fromX] = [await onA.call("peers.list"), await onX.call("peers.list")];
      return (
        fromA.some((p: Json) => p.hostId === xId && p.linked) &&
        fromX.some((p: Json) => p.hostId === aId && p.linked)
      );
    });
  });

  test("a computer that was off when it was removed hears it once it is back", async () => {
    const a = await Host.start({ env: { M4CODE_HOST_NAME: "alpha" } });
    const x = await Host.start({ env: { M4CODE_HOST_NAME: "xray" } });
    const onA = await a.connect();
    const onX = await x.connect();
    const [aId, xId] = [idOf(onA), idOf(onX)];
    await linkHosts(a, onA, x, onX);
    const phone = await pairClient(x, "x-phone", "xray phone");
    const samePort = { args: ["--port", new URL(x.http).port] };
    await x.stop();
    expect(await onA.call("peers.unlink", { hostId: xId })).toBeNull();
    expect((await onA.call("peers.list")).some((p: Json) => p.hostId === xId)).toBe(false);
    // What is left to say outlives the computer that has to say it.
    await a.stop();
    await a.boot();
    const onA2 = await a.connect();

    await x.boot(samePort);
    const onX2 = await x.connect();
    await eventually("X to leave the network", async () => {
      await onA2.call("peers.sync");
      return ((await onX2.call("peers.list")) as Json[]).length === 0;
    });
    expect((await post(x, "/peer-code", {}, phone.token)).status).toBe(401);
    expect(networkEntries(x)).toEqual([]);
    await eventually("A to have said it", () =>
      a.db((db) => (db.prepare("SELECT COUNT(*) AS n FROM settings_kv WHERE scope = 'network_farewells'").get() as { n: number }).n === 0));

    const { code } = await onA2.call("devices.pair");
    await onX2.call("peers.link", { address: a.http, code });
    expect((await onX2.call("peers.list")).some((p: Json) => p.hostId === aId && p.linked)).toBe(true);
  });

  test("the late news of a removal does not undo a new pairing", async () => {
    const a = await Host.start({ env: { M4CODE_HOST_NAME: "alpha" } });
    const b = await Host.start({ env: { M4CODE_HOST_NAME: "beta" } });
    const x = await Host.start({ env: { M4CODE_HOST_NAME: "xray" } });
    const onA = await a.connect();
    const onB = await b.connect();
    const onX = await x.connect();
    const xId = idOf(onX);
    await linkHosts(a, onA, b, onB);
    await linkHosts(a, onA, x, onX);
    await eventually("B and X to link", async () => {
      await syncAll(onA, onB, onX);
      return ((await onB.call("peers.list")) as Json[]).some((p) => p.hostId === xId && p.linked);
    });
    const samePort = (host: Host) => ({ args: ["--port", new URL(host.http).port] });
    const [portX, portB] = [samePort(x), samePort(b)];
    await x.stop();
    await onA.call("peers.unlink", { hostId: xId });
    const owes = () => b.db((db) => (db.prepare("SELECT COUNT(*) AS n FROM settings_kv WHERE scope = 'network_farewells'").get() as { n: number }).n);
    await eventually("B to hear of the removal", () => owes() === 1);
    await b.stop();

    // A no longer owes X the news, B still does.
    await x.boot(portX);
    const onX2 = await x.connect();
    const { code } = await onX2.call("devices.pair");
    await onA.call("peers.link", { address: x.http, code });
    // A out of reach, so B meets X with what it last knew.
    const portA = samePort(a);
    await a.stop();
    await b.boot(portB);
    const onB2 = await b.connect();
    await eventually("B to have told X", async () => {
      await onB2.call("peers.sync");
      return owes() === 0;
    });
    expect(networkEntries(x).find((m) => m.id === xId)?.removed).toBe(false);
    expect(((await onX2.call("peers.list")) as Json[]).some((p) => p.hostId === idOf(onA))).toBe(true);

    await a.boot(portA);
    const onA2 = await a.connect();
    await eventually("all three to be linked again", async () => {
      await syncAll(onA2, onB2, onX2);
      const [fromA, fromB] = [(await onA2.call("peers.list")) as Json[], (await onB2.call("peers.list")) as Json[]];
      return [fromA, fromB].every((list) => list.some((p) => p.hostId === xId && p.linked && p.reachable));
    });
  });

  test("a controlled computer that leaves disappears from the others", async () => {
    const a = await Host.start({ env: { M4CODE_HOST_NAME: "alpha" } });
    const x = await Host.start({ env: { M4CODE_HOST_NAME: "xray" } });
    const onA = await a.connect();
    const onX = await x.connect();
    const xId = idOf(onX);
    const { code } = await onA.call("devices.pair", { access: "controlled" });
    await onX.call("peers.link", { address: a.http, code });
    await eventually("A to reach X", async () =>
      ((await onA.call("peers.sync")) as Json[]).some((p) => p.hostId === xId && p.reachable));

    expect(await onX.call("peers.unlink", { hostId: xId })).toBeNull();
    await eventually("A to drop X", async () =>
      !((await onA.call("peers.sync")) as Json[]).some((p) => p.hostId === xId));
    expect(networkEntries(a).find((m) => m.id === xId)?.removed).toBe(true);
  });

  test("a computer with a network of its own is refused as controlled, and leaves no trace", async () => {
    const a = await Host.start({ env: { M4CODE_HOST_NAME: "alpha" } });
    const b = await Host.start({ env: { M4CODE_HOST_NAME: "beta" } });
    const x = await Host.start({ env: { M4CODE_HOST_NAME: "xray" } });
    const onA = await a.connect();
    const onB = await b.connect();
    const onX = await x.connect();
    const xId = idOf(onX);
    await linkHosts(b, onB, x, onX);
    const { code } = await onA.call("devices.pair", { access: "controlled" });
    await refuses(onX.call("peers.link", { address: a.http, code }), "forbidden", /already belongs to a network/);
    expect(await onA.call("peers.list")).toEqual([]);
    expect(networkEntries(a).some((m) => m.id === xId)).toBe(false);
    expect((await onX.call("peers.list")).some((p: Json) => p.hostId === idOf(onB) && p.linked)).toBe(true);
  });

  test("a request held open across a removal gets no code", async () => {
    const a = await Host.start({ env: { M4CODE_HOST_NAME: "alpha" } });
    const b = await Host.start({ env: { M4CODE_HOST_NAME: "beta" } });
    const onA = await a.connect();
    const onB = await b.connect();
    await linkHosts(a, onA, b, onB);
    const token = tokenFor(b, idOf(onA))!;
    expect((await post(a, "/peer-code", {}, token)).status).toBe(200);

    const answer = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const held = httpRequest(
        `${a.http}/peer-code`,
        { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "content-length": 2 } },
        (response) => {
          let body = "";
          response.on("data", (chunk) => (body += chunk));
          response.on("end", () => resolve({ status: response.statusCode ?? 0, body }));
        },
      );
      held.on("error", reject);
      // The headers and half the body arrive while the token still works, the rest once it does not.
      held.write("{", () => {
        void (async () => {
          await new Promise((done) => setTimeout(done, 200));
          await onA.call("peers.unlink", { hostId: idOf(onB) });
          held.end("}");
        })().catch(reject);
      });
    });
    expect(answer.status).toBe(401);
    expect(answer.body).not.toContain("code\":");
  });

  test("a code fetched for a computer that is removed meanwhile is not handed over", async () => {
    const a = await Host.start({ env: { M4CODE_HOST_NAME: "alpha" } });
    const b = await Host.start({ env: { M4CODE_HOST_NAME: "beta" } });
    const onA = await a.connect();
    const onB = await b.connect();
    await linkHosts(a, onA, b, onB);
    const token = tokenFor(b, idOf(onA))!;

    const fakeId = "slow-host";
    const address = { value: "" };
    let asked = () => {};
    let release = () => {};
    const reached = new Promise<void>((resolve) => (asked = resolve));
    const released = new Promise<void>((resolve) => (release = resolve));
    const fake = await fakeHost(async (seen) => {
      if (seen.path === "/.well-known/m4code/host") return { body: descriptor(fakeId, "slow", address.value) };
      if (seen.path === "/pair")
        return { body: { token: "slow-token", hostName: "slow", environmentId: fakeId, address: address.value, access: "full" } };
      if (seen.path === "/sync/v2") return { body: syncPayload(fakeId, "slow", address.value) };
      if (seen.path === "/peer-code") {
        asked();
        await released;
        return { body: { hostId: fakeId, hostName: "slow", address: address.value, code: "424242", expiresAt: Date.now() + 60_000 } };
      }
      return { status: 404, body: { error: "no" } };
    });
    address.value = fake.http;
    await onA.call("peers.link", { address: fake.http, code: "123456", access: "controlled" });

    const answer = post(a, "/peer-invite", { hostId: fakeId }, token);
    await reached;
    await onA.call("peers.unlink", { hostId: idOf(onB) });
    release();
    const response = await answer;
    expect(response.status).toBe(401);
    expect(await response.text()).not.toContain("424242");
  });

  test("setAccess voids and restores a computer's links, and X cannot raise itself", async () => {
    const a = await Host.start({ env: { M4CODE_HOST_NAME: "alpha" } });
    const b = await Host.start({ env: { M4CODE_HOST_NAME: "beta" } });
    const x = await Host.start({ env: { M4CODE_HOST_NAME: "xray" } });
    const onA = await a.connect();
    const onB = await b.connect();
    const onX = await x.connect();
    const [aId, bId, xId] = [idOf(onA), idOf(onB), idOf(onX)];

    await linkHosts(a, onA, b, onB);
    await linkHosts(a, onA, x, onX);
    await eventually("all three to know each other", async () => {
      await syncAll(onA, onB, onX);
      const [fromA, fromB, fromX] = [await onA.call("peers.list"), await onB.call("peers.list"), await onX.call("peers.list")];
      return (
        fromA.some((p: Json) => p.hostId === xId && p.linked) &&
        fromB.some((p: Json) => p.hostId === xId && p.linked) &&
        fromX.some((p: Json) => p.hostId === aId && p.linked) &&
        fromX.some((p: Json) => p.hostId === bId && p.linked)
      );
    });

    const toA = tokenFor(x, aId);
    const toB = tokenFor(x, bId);
    expect(toA).not.toBeNull();
    expect(toB).not.toBeNull();
    expect(await post(a, "/peer-code", {}, toA)).toMatchObject({ status: 200 });
    expect(await post(b, "/peer-code", {}, toB)).toMatchObject({ status: 200 });

    expect(await onA.call("peers.setAccess", { hostId: xId, access: "controlled" })).toBeNull();
    await eventually("X's tokens to be void on every member", async () => {
      await syncAll(onA, onB, onX);
      const [atA, atB, listA, listB] = await Promise.all([
        post(a, "/peer-code", {}, toA),
        post(b, "/peer-code", {}, toB),
        onA.call("peers.list"),
        onB.call("peers.list"),
      ]);
      return (
        atA.status === 401 &&
        atB.status === 401 &&
        (listA as Json[]).find((p) => p.hostId === xId)?.access === "controlled" &&
        (listB as Json[]).find((p) => p.hostId === xId)?.access === "controlled"
      );
    });
    expect(await onX.call("peers.list")).toEqual([]);
    await refuses(onX.call("peers.setAccess", { hostId: xId, access: "full" }), "forbidden", /Controlled only|Full access/);

    expect(await onA.call("peers.setAccess", { hostId: xId, access: "full" })).toBeNull();
    await eventually("X to have working links again", async () => {
      await syncAll(onA, onB, onX);
      const [fromX, fromA, fromB] = [await onX.call("peers.list"), await onA.call("peers.list"), await onB.call("peers.list")];
      const xa = fromX.find((p: Json) => p.hostId === aId);
      const xb = fromX.find((p: Json) => p.hostId === bId);
      return (
        xa?.linked === true &&
        xa.reachable === true &&
        xb?.linked === true &&
        xb.reachable === true &&
        fromA.find((p: Json) => p.hostId === xId)?.access === "full" &&
        fromB.find((p: Json) => p.hostId === xId)?.access === "full"
      );
    });
  });

  test("removing a phone on one computer signs it out of the other, but self-revoke stays local", async () => {
    const a = await Host.start({ env: { M4CODE_HOST_NAME: "alpha" } });
    const b = await Host.start({ env: { M4CODE_HOST_NAME: "beta" } });
    const onA = await a.connect();
    const onB = await b.connect();

    await linkHosts(a, onA, b, onB);
    const phoneOnA = await pairClient(a, "shared-phone", "phone");
    const phoneOnB = await pairClient(b, "shared-phone", "phone");
    await syncAll(onA, onB);
    const devicesA = (await onA.call("devices.list")) as Json[];
    const deviceA = devicesA.filter((d) => d.name === "phone").at(-1);
    expect(await onA.call("devices.revoke", { id: deviceA.id })).toBeNull();

    await eventually("the phone signed out of both computers", async () => {
      await syncAll(onA, onB);
      const [atA, atB] = await Promise.all([
        post(a, "/peer-code", {}, phoneOnA.token),
        post(b, "/peer-code", {}, phoneOnB.token),
      ]);
      return atA.status === 401 && atB.status === 401;
    });
    for (const socket of [phoneOnA.socket, phoneOnB.socket]) {
      socket.ws.send(JSON.stringify({ jsonrpc: "2.0", id: 901, method: "ping" }));
      await socket.until("the phone socket to close", () => socket.closed);
    }
    expect(((await onB.call("devices.list")) as Json[]).some((d) => d.name === "phone")).toBe(false);

    const localA = await pairClient(a, "self-phone", "phone");
    const localB = await pairClient(b, "self-phone", "phone");
    const own = ((await localA.socket.call("devices.list")) as Json[]).find((d) => d.current);
    expect(own).toBeTruthy();
    expect(await localA.socket.call("devices.revoke", { id: own.id })).toBeNull();
    expect((await post(a, "/peer-code", {}, localA.token)).status).toBe(401);
    await syncAll(onA, onB);
    // Live phone is still authenticated (not 401), and refused the peer-only `/peer-code` path (403).
    expect(await post(b, "/peer-code", {}, localB.token)).toMatchObject({ status: 403 });
    expect(((await onB.call("devices.list")) as Json[]).some((d) => d.name === "phone" && d.clientId === "self-phone")).toBe(true);
    expect(localB.socket.closed).toBe(false);
  });

  test("an older peer sends no network and still links and syncs both ways", async () => {
    const a = await Host.start({ env: { M4CODE_HOST_NAME: "alpha" } });
    const onA = await a.connect();
    const oldId = "old-host";
    const oldAddress = { value: "" };
    let peerToken: string | null = null;
    const replySettings = () => ({
      auto_compact: { value: false, updatedAt: Date.now() + 1_000, origin: oldId },
    });

    const fake = await fakeHost((seen) => {
      if (seen.path === "/.well-known/m4code/host") {
        return {
          body: {
            environmentId: oldId,
            hostName: "old",
            address: oldAddress.value,
            protocolVersion: 2,
            version: "1.0.0",
            capabilities: [],
            pairingOpen: false,
          },
        };
      }
      if (seen.path === "/pair") {
        peerToken = seen.body.peer?.token ?? null;
        return { body: { token: "old-token", hostName: "old", environmentId: oldId, address: oldAddress.value } };
      }
      if (seen.path === "/sync/v2") {
        return {
          body: syncPayload(oldId, "old", oldAddress.value, {
            fromMachine: "desktop",
            settings: replySettings(),
          }),
        };
      }
      return { status: 404, body: { error: "no" } };
    });
    oldAddress.value = fake.http;

    await onA.call("settings.set", { path: "client.theme", value: "from-alpha" });
    await onA.call("peers.link", { address: fake.http, code: "123456" });

    await eventually("A to link and sync with the old peer", async () => {
      await onA.call("peers.sync");
      const peers = (await onA.call("peers.list")) as Json[];
      const peer = peers.find((p) => p.hostId === oldId);
      return peer?.linked === true && peer.reachable === true && peer.access === "full";
    });

    const outgoing = fake.requests.filter((r) => r.path === "/sync/v2").at(-1)!;
    expect(outgoing.headers.authorization).toBe("Bearer old-token");
    expect(outgoing.body.settings["client.theme"].value).toBe("from-alpha");
    expect(outgoing.body.network).toBeInstanceOf(Array);
    await eventually("A to take the old peer's setting", async () => (await onA.call("settings.get")).auto_compact === false);

    expect(peerToken).not.toBeNull();
    const direct = await a.fetch("/sync/v2", {
      method: "POST",
      token: peerToken,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(
        syncPayload(oldId, "old", fake.http, {
          settings: { follow_up: { value: "queue", updatedAt: Date.now() + 2_000, origin: oldId } },
        }),
      ),
    });
    expect(direct.status).toBe(200);
    await eventually("A to take the old peer's direct sync", async () => (await onA.call("settings.get")).follow_up === "queue");
  });
});
