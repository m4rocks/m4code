// Pairing, device tokens, revocation, scopes, and the CLI's own rules for starting a host.

import { execFileSync, spawnSync } from "node:child_process";
import { beforeAll, describe, expect, test } from "vite-plus/test";

import { PROTOCOL, refuses, type Client, type Json } from "./lib/client.ts";
import { hostCommand, hostEnv, makeFolders } from "./lib/env.ts";
import { eventually, freePort, Host, remove, tempDir } from "./lib/host.ts";
import { upgrade } from "./lib/http.ts";

let host: Host;
let owner: Client;
beforeAll(async () => {
  host = await Host.start();
  owner = await host.connect();
});

const pairRequest = (body: unknown, headers: Record<string, string> = {}) =>
  host.fetch("/pair", { method: "POST", token: null, headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
const code = async () => (await owner.call("devices.pair")).code as string;
const wrong = (open: string[]) => ["000000", "111111", "222222", "333333", "444444"].find((c) => !open.includes(c))!;

describe("pairing", () => {
  test("devices.pair answers a six-digit code, its expiry five minutes off, and where to go", async () => {
    const before = Date.now();
    const pairing = await owner.call("devices.pair");
    expect(pairing.code).toMatch(/^\d{6}$/);
    expect(pairing.expiresAt - before).toBeGreaterThan(299_000);
    expect(pairing.expiresAt - before).toBeLessThan(302_000);
    expect(pairing.url).toBe(host.http);
    const descriptor = await (await host.fetch("/.well-known/m4code/host", { token: null })).json() as Json;
    expect(descriptor.pairingOpen).toBe(true);
    await pairRequest({ code: pairing.code, name: "used up" });
  });

  test("a code redeems once, for a token, the host's names, its address and a cookie", async () => {
    const one = await code();
    const response = await pairRequest({ code: ` ${one} `, name: "  My phone  " });
    expect(response.status).toBe(200);
    const body = await response.json() as Json;
    expect(body).toEqual({ token: expect.stringMatching(/^[0-9a-f]{64}$/), hostName: "contract-host", environmentId: expect.any(String), address: host.http, access: "full" });
    expect(response.headers.get("set-cookie")).toBe(`m4code_token=${body.token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000`);
    const again = await pairRequest({ code: one, name: "second" });
    expect(again.status).toBe(403);
    expect((await owner.call("devices.list")).some((d: Json) => d.name === "My phone")).toBe(true);
  });

  test("a blank name becomes Unnamed device", async () => {
    await pairRequest({ code: await code(), name: "   " });
    expect((await owner.call("devices.list")).some((d: Json) => d.name === "Unnamed device")).toBe(true);
  });

  test("five wrong guesses close pairing, counting down, for every open code at once", async () => {
    const fresh = await Host.start();
    const client = await fresh.connect();
    const first = (await client.call("devices.pair")).code as string;
    const open = (await client.call("devices.pair")).code as string;
    const guess = async (value: string) => {
      const response = await fresh.fetch("/pair", { method: "POST", token: null, headers: { "content-type": "application/json" }, body: JSON.stringify({ code: value, name: "x" }) });
      return [response.status, (await response.json() as Json).error];
    };
    for (const left of [4, 3, 2, 1]) expect(await guess(wrong([first, open]))).toEqual([403, `Wrong code. ${left} attempts left.`]);
    expect(await guess(wrong([first, open]))).toEqual([403, "Wrong code. Open pairing on the host again."]);
    const closed = "Pairing is not open on this host, or its code expired. Open pairing on the host again.";
    expect(await guess(open)).toEqual([403, closed]);
    expect(await guess(first)).toEqual([403, closed]);
  });

  test("four codes the user opened all stay open; a fifth is refused, and the first is not evicted", async () => {
    const fresh = await Host.start();
    const client = await fresh.connect();
    const codes: string[] = [];
    for (let i = 0; i < 4; i++) codes.push((await client.call("devices.pair")).code);
    // Every open code is one the user is reading off a screen, so a fifth is refused rather than silently killing one.
    await refuses(client.call("devices.pair"), "conflict", /^Too many pairing codes are already open/);
    const redeem = (value: string) => fresh.fetch("/pair", { method: "POST", token: null, headers: { "content-type": "application/json" }, body: JSON.stringify({ code: value, name: "x" }) });
    for (const value of codes) expect((await redeem(value)).status).toBe(200);
  });

  test("codes for peers never push out a code the user is reading, and stop at four", async () => {
    const fresh = await Host.start();
    const client = await fresh.connect();
    const self = client.welcome.host.environmentId;
    const redeem = (value: string) => fresh.fetch("/pair", { method: "POST", token: null, headers: { "content-type": "application/json" }, body: JSON.stringify({ code: value, name: "x" }) });
    const shown = (await client.call("devices.pair")).code;
    for (let i = 0; i < 6; i++) await client.call("peers.invite", { hostId: self });
    expect((await redeem(shown)).status).toBe(200);
    for (let i = 0; i < 4; i++) await client.call("devices.pair");
    await refuses(client.call("peers.invite", { hostId: self }), "failed", "Too many pairing codes are already open.");
  });

  test("a body that is not what /pair takes is refused without spending an attempt", async () => {
    const open = await code();
    expect((await pairRequest({ name: "no code" })).status).toBe(422);
    expect((await host.fetch("/pair", { method: "POST", token: null, body: "code" })).status).toBe(415);
    expect((await pairRequest({ code: open, name: "still fine" })).status).toBe(200);
  });

  for (const how of ["replaces", "cookie"] as const) {
    test(`pairing again with the old token in ${how} leaves one device`, async () => {
      const first = await (await pairRequest({ code: await code(), name: `again-${how}` })).json() as Json;
      const body = { code: await code(), name: `again-${how}`, ...(how === "replaces" ? { replaces: first.token } : {}) };
      const headers: Record<string, string> = how === "cookie" ? { cookie: `m4code_token=${first.token}` } : {};
      const second = await (await pairRequest(body, headers)).json() as Json;
      expect((await owner.call("devices.list")).filter((d: Json) => d.name === `again-${how}`)).toHaveLength(1);
      expect((await host.fetch("/files/image?path=x", { token: first.token })).status).toBe(401);
      expect((await upgrade(host.address, `/ws?protocol=${PROTOCOL}&token=${second.token}`)).status).toBe(101);
    });
  }
});

describe("devices", () => {
  test("a paired device gets every scope but session, and is listed with what it said it is", async () => {
    const device = await host.pair("laptop");
    const client = await host.connect({ clientKind: "browser", clientId: "stable-id" }, device.token);
    const row = host.db((db) => db.prepare("SELECT * FROM devices WHERE id = ?").get(device.id)) as Json;
    expect(row.scopes.split(",")).toEqual(["read", "write", "terminal", "orchestrate"]);
    expect(row.token_hash).not.toContain(device.token);
    const listed = (await client.call("devices.list")).find((d: Json) => d.id === device.id);
    expect(listed).toMatchObject({ name: "laptop", clientKind: "browser", clientId: "stable-id", current: true, online: true, peerLink: false, scopes: ["read", "write", "terminal", "orchestrate"] });
    const seen = (await owner.call("devices.list")).find((d: Json) => d.id === device.id);
    expect(seen).toMatchObject({ current: false, online: true, pairedAt: expect.any(Number) });
    await client.close();
    await eventually("the device to read offline", async () => (await owner.call("devices.list")).find((d: Json) => d.id === device.id).online === false);
  });

  test("a client kind the host does not know is not kept", async () => {
    const device = await host.pair("odd-kind");
    await host.connect({ clientKind: "toaster" }, device.token);
    const listed = (await owner.call("devices.list")).find((d: Json) => d.id === device.id);
    expect(listed.clientKind).toBeNull();
  });

  test("a client id over 64 characters is not kept", async () => {
    const device = await host.pair("long-id");
    await host.connect({ clientKind: "browser", clientId: "x".repeat(65) }, device.token);
    const listed = (await owner.call("devices.list")).find((d: Json) => d.id === device.id);
    expect(listed.clientId ?? null).toBeNull();
  });

  test("a revoked device loses its socket before its next call is answered, and its token", async () => {
    const device = await host.pair("revoked");
    const client = await host.connect({}, device.token);
    const mark = owner.mark();
    expect(await owner.call("devices.revoke", { id: device.id })).toBeNull();
    await owner.event("the settings event", (e) => e.type === "settings", mark);
    client.ws.send(JSON.stringify({ jsonrpc: "2.0", id: 99, method: "ping" }));
    await client.until("the close", () => client.closed);
    expect(client.raw.some((line) => line.includes('"id":99'))).toBe(false);
    expect((await upgrade(host.address, `/ws?protocol=${PROTOCOL}&token=${device.token}`)).status).toBe(401);
    expect((await owner.call("devices.list")).some((d: Json) => d.id === device.id)).toBe(false);
  });

  test("devices.revoke needs an id, and an unknown one is accepted", async () => {
    await refuses(owner.call("devices.revoke"), "bad_request", /^Bad parameters:/);
    expect(await owner.call("devices.revoke", { id: "nobody" })).toBeNull();
  });

  test("a paired token outlives a restart, and the window's token does not", async () => {
    const fresh = await Host.start();
    const device = await fresh.pair("survivor");
    const old = fresh.token;
    await fresh.kill();
    await fresh.boot();
    expect(fresh.token).not.toBe(old);
    expect((await upgrade(fresh.address, `/ws?protocol=${PROTOCOL}&token=${old}`)).status).toBe(401);
    expect((await upgrade(fresh.address, `/ws?protocol=${PROTOCOL}&token=${device.token}`)).status).toBe(101);
  });
});

describe("the command line", () => {
  const cli = (args: string[], env: Record<string, string> = {}) => {
    const folders = makeFolders(tempDir());
    try {
      const [program, ...before] = hostCommand();
      return spawnSync(program, [...before, ...args, ...(args[0] === "--host" ? ["--data", folders.data] : [])], { env: hostEnv(folders, env), encoding: "utf8", timeout: 90_000 });
    } finally {
      remove(folders.root);
    }
  };

  test("--version prints the version", () => {
    const [program, ...before] = hostCommand();
    expect(execFileSync(program, [...before, "--version"], { encoding: "utf8" })).toMatch(/^m4code \d+\.\d+\.\d+\S*\r?\n$/);
  });

  test("a --port that is no port exits 2", () => {
    const run = cli(["--host", "--port", "70000"]);
    expect(run.status).toBe(2);
    expect(run.stderr).toContain("m4code: --port 70000 is not a port number");
  });

  test("a --bind that is no address exits 2", () => {
    const run = cli(["--host", "--bind", "localhost"]);
    expect(run.status).toBe(2);
    expect(run.stderr).toContain("m4code: --bind localhost is not an address like 127.0.0.1:8734");
  });

  test("a --bind beyond loopback and the tailnet is refused without --allow-bind", () => {
    for (const address of ["0.0.0.0:0", "192.168.1.2:1", "100.200.1.2:1", "[::]:0"]) {
      const run = cli(["--host", "--bind", address]);
      expect(run.status).toBe(1);
      expect(run.stderr).toContain(`Refusing to listen on ${address}: only loopback and Tailscale (100.64.0.0/10) addresses are allowed without --allow-bind.`);
    }
  });

  for (const how of ["--port", "M4CODE_HOST_PORT", "--bind"]) {
    test(`${how} picks the port`, async () => {
      const port = await freePort();
      const options = how === "--port" ? { args: ["--port", String(port)] }
        : how === "--bind" ? { args: ["--bind", `127.0.0.1:${port}`] }
        : { env: { M4CODE_HOST_PORT: String(port) } };
      const fresh = await Host.start(options);
      expect(fresh.address).toBe(`127.0.0.1:${port}`);
    });
  }

  test("a port already in use exits 1", async () => {
    const port = host.address.split(":")[1];
    const run = cli(["--host", "--port", port]);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain(`Could not listen on 127.0.0.1:${port}`);
  });

  test("a second host on the same data folder names the first and exits 1", () => {
    const [program, ...before] = hostCommand();
    const run = spawnSync(program, [...before, "--host", "--data", host.data], { env: hostEnv(host.folders), encoding: "utf8", timeout: 90_000 });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain(`m4code: another m4code already serves this data folder at ws://${host.address}/ws.`);
    expect(host.advert().token).toBe(host.token);
  });
});
