// The socket: upgrade, authentication, origins, protocol version, JSON-RPC errors and `host.*`.

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, test } from "vite-plus/test";

import { PROTOCOL, refuses, type Client, type Json } from "./lib/client.ts";
import { Host } from "./lib/host.ts";
import { upgrade } from "./lib/http.ts";

let host: Host;
let client: Client & { welcome: Json };
beforeAll(async () => {
  host = await Host.start();
  client = await host.connect();
});

const ws = (query: string, headers: Record<string, string> = {}) => upgrade(host.address, `/ws${query}`, headers);
const current = () => `?protocol=${PROTOCOL}&token=${host.token}`;

describe("protocol version", () => {
  for (const [name, query] of [["an older", "?protocol=1"], ["a newer", "?protocol=3"], ["no", ""]]) {
    test(`an upgrade naming ${name} version is answered 426 Update m4code, before any auth`, async () => {
      const answer = await ws(query);
      expect(answer).toMatchObject({ status: 426, body: "Update m4code" });
    });
  }

  test("an upgrade with the current version and the token is accepted", async () => {
    expect((await ws(current())).status).toBe(101);
  });

  for (const [name, protocolVersion] of [["missing", undefined], ["older", 1], ["a string", "2"]] as const) {
    test(`host.hello with a ${name} protocolVersion is refused`, async () => {
      await refuses(client.call("host.hello", { clientKind: "desktop", deviceName: "x", protocolVersion }), "unsupported", "Update m4code");
    });
  }
});

describe("authentication", () => {
  test("no credentials: 401, pair first", async () => {
    expect(await ws(`?protocol=${PROTOCOL}`)).toMatchObject({ status: 401, body: "Pair this device first." });
  });

  test("a wrong token: 401", async () => {
    const answer = await ws(`?protocol=${PROTOCOL}&token=${"0".repeat(64)}`);
    expect(answer).toMatchObject({ status: 401, body: "This device is not paired, or its pairing was revoked." });
  });

  test("the token as a bearer header", async () => {
    expect((await ws(`?protocol=${PROTOCOL}`, { Authorization: `Bearer ${host.token}` })).status).toBe(101);
  });

  test("the token as the m4code_token cookie, among others", async () => {
    const answer = await ws(`?protocol=${PROTOCOL}`, { Cookie: `theme=dark; m4code_token=${host.token}; x=1` });
    expect(answer.status).toBe(101);
  });

  test("a wrong query token is not rescued by a good cookie", async () => {
    const answer = await ws(`?protocol=${PROTOCOL}&token=nope`, { Cookie: `m4code_token=${host.token}` });
    expect(answer.status).toBe(401);
  });

  test("the token is 64 hex characters, and host.json holds the address and process", () => {
    const advert = host.advert();
    expect(advert.token).toMatch(/^[0-9a-f]{64}$/);
    expect(advert).toEqual({ url: `ws://${host.address}/ws`, http: `http://${host.address}`, token: host.token, pid: host.proc!.pid });
  });

  test("the token is never printed to the console", () => {
    expect(host.output).not.toContain(host.token);
  });
});

describe("origins", () => {
  const cookie = () => ({ Cookie: `m4code_token=${host.token}` });

  test("a cookie from the host's own origin is accepted", async () => {
    expect((await ws(`?protocol=${PROTOCOL}`, { ...cookie(), Origin: host.http })).status).toBe(101);
  });

  for (const origin of ["http://localhost:1420", "http://127.0.0.1:1420"]) {
    test(`a cookie from the window origin ${origin} is accepted`, async () => {
      expect((await ws(`?protocol=${PROTOCOL}`, { ...cookie(), Origin: origin })).status).toBe(101);
    });
  }

  for (const origin of ["https://evil.example", "http://localhost:3000", "null"]) {
    test(`a cookie from the origin ${origin} is refused with 403`, async () => {
      const answer = await ws(`?protocol=${PROTOCOL}`, { ...cookie(), Origin: origin });
      expect(answer).toMatchObject({ status: 403, body: "That origin may not connect to this host." });
    });
  }

  test("an explicit token is accepted from any origin", async () => {
    expect((await ws(current(), { Origin: "https://evil.example" })).status).toBe(101);
  });
});

describe("JSON-RPC", () => {
  test("ping answers pong", async () => {
    expect(await client.call("ping")).toBe("pong");
  });

  test("a frame that is not JSON answers a parse error with a null id, and the socket stays", async () => {
    const socket = await host.socket();
    socket.ws.send("{nope");
    const answer = await socket.until("the parse error", () => socket.raw.find((line) => !line.includes('"method"')));
    expect(JSON.parse(answer)).toEqual({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
    expect(await socket.call("ping")).toBe("pong");
  });

  test("an unknown method is unsupported", async () => {
    await refuses(client.call("threads.explode"), "unsupported", "Unknown method threads.explode.");
  });

  test("a call without params is a bad request naming the missing field", async () => {
    await refuses(client.call("threads.rename"), "bad_request", /^Bad parameters: missing field `id`/);
  });

  test("an error carries its number, its message and its ErrorCode name", async () => {
    await client.call("threads.get", { id: "nope" }).catch(() => {});
    const reply = client.raw.map((r): Json => JSON.parse(r)).filter((r: Json) => r.error).at(-1);
    expect(reply.error).toEqual({ code: -32004, message: "No such thread.", data: { code: "not_found" } });
  });

  test("the id is echoed as it was sent", async () => {
    const socket = await host.socket();
    socket.ws.send(JSON.stringify({ jsonrpc: "2.0", id: "seven", method: "ping" }));
    const pong = await socket.until("the pong", () => socket.raw.find((line) => !line.includes('"method"')));
    expect(JSON.parse(pong)).toEqual({ jsonrpc: "2.0", id: "seven", result: "pong" });
  });

  test("a frame over 8 MiB ends the socket", async () => {
    const socket = await host.socket();
    socket.ws.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping", params: { pad: "x".repeat(9 * 1024 * 1024) } }));
    await socket.until("the close", () => socket.closed);
    expect(socket.raw.some((line) => line.includes('"id":1'))).toBe(false);
  });
});

describe("host.hello", () => {
  test("the welcome describes the host", () => {
    const { host: described, home, projects, threads, usage, peers, seq, settings, harnesses } = client.welcome;
    expect(described).toMatchObject({ hostName: "contract-host", protocolVersion: 2, address: host.http, pairingOpen: false });
    expect(described.environmentId).toMatch(/^[0-9a-f-]{36}$/);
    expect(described.machine).toMatch(/^(desktop|laptop)$/);
    expect(described.capabilities).toContain("headless");
    expect(described.capabilities).toContain("session-replication-v2");
    expect(typeof home).toBe("string");
    expect({ projects, threads, usage, peers }).toEqual({ projects: [], threads: [], usage: [], peers: [] });
    expect(typeof seq).toBe("number");
    expect(settings.tailscale_serve).toBe(false);
    expect(harnesses.every((h: Json) => h.enabled)).toBe(true);
  });

  test("the welcome names the user's home folder", async () => {
    const homed = await Host.start({ home: true });
    // The reference on Windows answers the real profile whatever USERPROFILE says; a port may follow the variable.
    expect([homedir(), homed.folders.home]).toContain((await homed.connect()).welcome.home);
  });

  test("the welcome's version and capabilities match the public descriptor", async () => {
    const descriptor = await (await host.fetch("/.well-known/m4code/host", { token: null })).json();
    expect(client.welcome.host).toEqual(descriptor);
  });

  test("the welcome carries threads and projects that exist", async () => {
    const thread = await client.chat(host.work, "for the welcome");
    const later = await host.connect();
    expect(later.welcome.threads.map((t: Json) => t.id)).toContain(thread.id);
    expect(later.welcome.projects[0]).toMatchObject({ path: host.work, name: "work", trusted: true, branch: "main" });
    expect(later.welcome.seq).toBeGreaterThan(client.welcome.seq);
    expect(typeof later.welcome.bootId).toBe("string");

    // Conditional host.hello with matching bootId + seq omits threads and projects.
    const unchanged = await later.call("host.hello", {
      clientKind: "browser",
      deviceName: "phone",
      protocolVersion: PROTOCOL,
      ifBootId: later.welcome.bootId,
      ifSeq: later.welcome.seq,
    });
    expect(unchanged.threadsUnchanged).toBe(true);
    expect(unchanged.threads).toEqual([]);
    expect(unchanged.projects).toEqual([]);

    // Mismatched bootId or stale seq returns the full threads and projects list.
    const stale = await later.call("host.hello", {
      clientKind: "browser",
      deviceName: "phone",
      protocolVersion: PROTOCOL,
      ifBootId: "wrong-boot",
      ifSeq: later.welcome.seq,
    });
    expect(stale.threadsUnchanged).toBeUndefined();
    expect(stale.threads.map((t: Json) => t.id)).toContain(thread.id);
  });

  test("host.visibility answers null and needs a boolean", async () => {
    expect(await client.call("host.visibility", { visible: false })).toBeNull();
    expect(await client.call("host.visibility", { visible: true })).toBeNull();
    await refuses(client.call("host.visibility", { visible: "yes" }), "bad_request", /^Bad parameters:/);
  });

  test("the log goes into the data folder", () => {
    expect(() => readFileSync(join(host.data, "host.json"))).not.toThrow();
  });
});
