import { join } from "node:path";
// `peers.*`, `replicas.*` and the routes hosts use between themselves, with two hosts on loopback.

import { createHash } from "node:crypto";
import { beforeAll, describe, expect, test } from "vite-plus/test";

import { refuses, type Client, type Json } from "./lib/client.ts";
import { eventually, git, Host } from "./lib/host.ts";

let a: Host;
let b: Host;
/** The window's sockets on each. */
let onA: Client & { welcome: Json };
let onB: Client & { welcome: Json };
let aId: string;
let bId: string;

beforeAll(async () => {
  a = await Host.start({ env: { M4CODE_HOST_NAME: "alpha" } });
  b = await Host.start({ env: { M4CODE_HOST_NAME: "beta" } });
  onA = await a.connect();
  onB = await b.connect();
  aId = onA.welcome.host.environmentId;
  bId = onB.welcome.host.environmentId;
});

const link = async () => {
  const { code } = await onA.call("devices.pair");
  return onB.call("peers.link", { address: a.http, code });
};
/** The token `from` holds to call `to`. */
const tokenFor = (from: Host, to: string) => from.db((db) => (db.prepare("SELECT token FROM peers WHERE host_id = ?").get(to) as { token: string }).token);
const post = (host: Host, path: string, body: unknown, token?: string | null) =>
  host.fetch(path, { method: "POST", token, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const sha = (data: string) => createHash("sha256").update(data).digest("hex");

describe("peers.link refusals", () => {
  test("an address or code that cannot be", async () => {
    await refuses(onB.call("peers.link", { address: "  ", code: "123456" }), "bad_request", "Enter a host address.");
    await refuses(onB.call("peers.link", { address: "ftp://127.0.0.1", code: "123456" }), "bad_request", "Use an http:// or https:// address.");
    await refuses(onB.call("peers.link", { address: "http://[", code: "123456" }), "bad_request", "That address is not a valid URL.");
    await refuses(onB.call("peers.link", { address: "http://192.168.1.2:1", code: "123456" }), "bad_request", /Tailscale/);
    await refuses(onB.call("peers.link", { address: "example.com", code: "123456" }), "bad_request", /Tailscale/);
    await refuses(onB.call("peers.link", { address: a.address, code: "12-34" }), "bad_request", "Enter the 6-digit pairing code.");
  });

  test("this machine's own address", async () => {
    const { code } = await onB.call("devices.pair");
    await refuses(onB.call("peers.link", { address: b.http, code }), "bad_request", "That address belongs to this machine.");
  });

  test("an address nothing answers at", async () => {
    await refuses(onB.call("peers.link", { address: "127.0.0.1:9", code: "123456" }), "failed", /.+/);
  });

  test("a wrong code, which leaves no device behind", async () => {
    const before = (await onB.call("devices.list")).length;
    await onA.call("devices.pair");
    await refuses(onB.call("peers.link", { address: a.http, code: "000000" }), "forbidden", /code/i);
    expect((await onB.call("devices.list")).length).toBe(before);
  });
});

describe("linked hosts", () => {
  let thread: Json;
  beforeAll(async () => {
    thread = await onA.chat(a.work, "shared history");
    const { code } = await onA.call("devices.pair");
    // The bare address and a spaced code, as a person types them.
    const summary = await onB.call("peers.link", { address: a.address, code: `${code.slice(0, 3)} ${code.slice(3)}` });
    expect(summary).toMatchObject({ hostId: aId, hostName: "alpha", address: a.http, linked: true });
  });

  test("each lists the other, and each gave the other a device", async () => {
    const [fromB, fromA] = [await onB.call("peers.list"), await onA.call("peers.list")];
    expect([fromB[0].machine, fromA[0].machine]).toEqual(["server", "server"]);
    expect(fromB.map((p: Json) => [p.hostId, p.hostName, p.linked])).toEqual([[aId, "alpha", true]]);
    expect(fromA.map((p: Json) => [p.hostId, p.hostName, p.linked])).toEqual([[bId, "beta", true]]);
    for (const client of [onA, onB]) {
      expect((await client.call("devices.list")).filter((d: Json) => d.peerLink).map((d: Json) => d.name)).toEqual([expect.stringMatching(/^Peer · /)]);
    }
  });

  test("peers.sync answers each peer with its recent sessions", async () => {
    const peers = await onB.call("peers.sync");
    expect(peers[0]).toMatchObject({ hostId: aId, reachable: true, lastError: null });
    expect(peers[0].threads.map((t: Json) => t.id)).toContain(thread.id);
  });

  test("shared settings cross over, others stay", async () => {
    await onA.call("settings.set", { updates: [{ path: "client.theme", value: "midnight" }, { path: "wake_lock", value: false }] });
    await eventually("the theme on B", async () => (await onB.call("settings.get")).client?.theme === "midnight");
    expect((await onB.call("settings.get")).wake_lock).toBe(true);
  });

  test("peers.invite answers a fresh code for the peer, and for this host itself", async () => {
    const invite = await onB.call("peers.invite", { hostId: aId });
    expect(invite).toEqual({ hostId: aId, hostName: "alpha", address: a.http, code: expect.stringMatching(/^\d{6}$/), expiresAt: expect.any(Number) });
    expect((await post(a, "/pair", { code: invite.code, name: "invited" }, null)).status).toBe(200);
    expect((await onB.call("peers.invite", { hostId: bId })).hostId).toBe(bId);
    await refuses(onB.call("peers.invite", { hostId: "nobody" }), "not_found", "No such peer host.");
  });

  test("the peer routes serve a linked peer's token and no one else's", async () => {
    const token = tokenFor(b, aId);
    const code = await post(a, "/peer-code", { own: true }, token);
    expect(await code.json()).toMatchObject({ hostId: aId, code: expect.stringMatching(/^\d{6}$/) });
    expect((await post(a, "/peer-code", {}, "nope")).status).toBe(401);
    const device = await a.pair("narrow", ["read", "write"]);
    for (const [path, body] of [["/peer-code", {}], ["/peer-invite", { hostId: aId }], ["/peer-unlink", { environmentId: bId }], ["/peer-bridge", { tool: "list_models" }]] as const) {
      const response = await post(a, path, body, device.token);
      expect([response.status, await response.json()]).toEqual([403, { error: "This device lacks orchestrate permission." }]);
    }
    const hop = await post(a, "/peer-invite", { hostId: bId, hops: 3 }, token);
    expect([hop.status, await hop.json()]).toEqual([502, { error: "Peer invite exceeded maximum hop limit." }]);
  });

  test("/peer-bridge runs a cross-session action and says how it went", async () => {
    const token = tokenFor(b, aId);
    const listed = await (await post(a, "/peer-bridge", { tool: "list_code_sessions" }, token)).json() as Json;
    expect(listed.ok).toBe(true);
    expect(listed.text).toContain(thread.id);
    const unknown = await (await post(a, "/peer-bridge", { tool: "rm_rf" }, token)).json() as Json;
    expect(unknown).toEqual({ ok: false, text: "m4code peer bridge does not handle rm_rf." });
  });

  test("/sync/v2 needs the version and an orchestrate token, and /sync alone is refused", async () => {
    const token = tokenFor(b, aId);
    for (const path of ["/sync", "/sync/v2", "/session-sync", "/session-sync/v2"]) {
      const response = await post(a, path, {}, token);
      expect([path, response.status, await response.json()]).toEqual([path, 400, { error: "Update m4code" }]);
    }
    expect((await post(a, "/sync/v2", { protocolVersion: 2 }, "nope")).status).toBe(401);
    const reply = await (await post(a, "/sync/v2", { protocolVersion: 2, fromEnvironmentId: "ignored", fromHostName: "x" }, token)).json() as Json;
    // Hosts up to beta.13 refuse a payload whose kind is any other word.
    expect(reply).toMatchObject({ fromMachine: expect.stringMatching(/^(desktop|laptop)$/), fromServer: true });
    for (const peer of reply.peers) expect(peer).toMatchObject({ machine: expect.stringMatching(/^(desktop|laptop)$/), server: true });
    expect(reply).toMatchObject({ protocolVersion: 2, fromEnvironmentId: aId, fromHostName: "alpha" });
  });

  test("/session-sync/v2 serves a linked peer its owner's rows and checkpoint blocks only", async () => {
    const token = tokenFor(b, aId);
    const read = (body: Json, as = token) => post(a, "/session-sync/v2", { protocolVersion: 2, ...body }, as);
    const list = await (await read({ method: "list", known: {} })).json() as Json;
    const row = list.rows.find((r: Json) => r.id === thread.id);
    expect(row).toMatchObject({ hostId: aId, hostName: "alpha" });
    const snapshot = await (await read({ method: "snapshot", id: thread.id, version: row.contentVersion })).json() as Json;
    const block = await (await read({ method: "block", hash: snapshot.blocks[0] })).json() as string;
    expect(sha(block)).toBe(snapshot.blocks[0]);
    const data = "never in a checkpoint";
    await onA.call("replicas.upload", { hash: sha(data), data });
    expect((await read({ method: "block", hash: sha(data) })).status).toBe(400);
    expect((await read({ method: "delete" })).status).toBe(400);
    const unlinked = await a.pair("not-a-peer");
    expect((await read({ method: "list", known: {} }, unlinked.token)).status).toBe(403);
  });

  test("replicas: list, snapshot and block give a settled conversation's checkpoint", async () => {
    const list = await onA.call("replicas.list", { known: {} });
    const { contentVersion: version } = list.rows.find((r: Json) => r.id === thread.id);
    expect(version).toBeGreaterThan(0);
    const snapshot = await onA.call("replicas.snapshot", { id: thread.id, version });
    expect(snapshot).toMatchObject({ version, branch: "main" });
    const [head, checkpoint] = (await onA.call("replicas.list", { known: {} })).heads[aId][thread.id];
    expect([head >= version, checkpoint]).toEqual([true, version]);
    const data = (await Promise.all(snapshot.blocks.map((hash: string) => onA.call("replicas.block", { hash })))).join("");
    const items = JSON.parse(data);
    expect(items[0][0]).toEqual({ User: "shared history" });
    // With the heads it already has, nothing is sent again.
    const after = await onA.call("replicas.list", { known: (await onA.call("replicas.list", { known: {} })).heads });
    expect(after.rows.filter((r: Json) => r.id === thread.id)).toEqual([]);
    await refuses(onA.call("replicas.snapshot", { id: thread.id, version: version + 1 }), "conflict", "The conversation changed. Sync again.");
    await refuses(onA.call("replicas.snapshot", { id: "nope", version: 1 }), "conflict", "The source session is gone.");
  });

  test("replicas.snapshot refuses a running turn", async () => {
    const busy = await onA.chat(a.work);
    await onA.busy(busy.id);
    await refuses(onA.call("replicas.snapshot", { id: busy.id, version: 1 }), "conflict", "Wait for the current turn to finish.");
    await onA.release(busy.id);
  });

  test("replicas.upload stages a block that matches its digest, and missing names the rest", async () => {
    const data = "a block of " + Math.random();
    const other = sha("never uploaded");
    expect(await onA.call("replicas.missing", { blocks: [sha(data), other] })).toEqual([sha(data), other]);
    expect(await onA.call("replicas.upload", { hash: sha(data), data })).toBeNull();
    expect(await onA.call("replicas.missing", { blocks: [sha(data), other] })).toEqual([other]);
    await refuses(onA.call("replicas.upload", { hash: other, data }), "conflict", "Invalid conversation block.");
    const big = "x".repeat(256 * 1024 + 1);
    await refuses(onA.call("replicas.upload", { hash: sha(big), data: big }), "conflict", "Invalid conversation block.");
    await refuses(onA.call("replicas.nothing"), "bad_request", "Unknown replication method.");
  });

  test("replicas.apply skips an unlinked host, and rejects a manifest with a missing block", async () => {
    const row = { id: "r1", hostId: "stranger", hostName: "s", version: 1, guard: 1, contentVersion: 1, floor: 0, summary: null, projectName: null, checkpoint: null };
    expect(await onA.call("replicas.apply", { rows: [row] })).toEqual({ stale: [], unlinked: ["stranger"], moved: [] });
    const summary = (await onA.call("threads.get", { id: thread.id })).summary;
    const broken = { ...row, id: thread.id, hostId: bId, summary, checkpoint: { version: 1, savedAt: 1, branch: null, head: null, dirty: null, blocks: [sha("absent")] } };
    await refuses(onA.call("replicas.apply", { rows: [broken] }), "conflict", "Incomplete conversation. Sync again.");
    await refuses(onA.call("replicas.apply", { rows: [{ ...broken, summary: { ...summary, id: "other" } }] }), "conflict", "Invalid session summary.");
  });

  test("a close decided elsewhere is applied by the owner, and a stale one is named", async () => {
    const owned = await onA.chat(a.work, "close me from afar");
    const state = (await onA.call("replicas.list", { known: {} })).rows.find((r: Json) => r.id === owned.id);
    const change = { op: "op-1", hostId: aId, id: owned.id, guard: state.guard, order: 1, closedAt: Date.now(), lastActivity: state.summary.lastActivity };
    expect(await onA.call("replicas.apply", { changes: [{ ...change, op: "op-old", guard: state.guard - 1 }] })).toEqual({ stale: ["op-old"], unlinked: [], moved: [] });
    expect(await onA.call("replicas.apply", { changes: [change] })).toEqual({ stale: [], unlinked: [], moved: [] });
    await onA.until("closed", () => onA.threads[owned.id].closedAt !== null);
    expect(await onA.call("replicas.apply", { changes: [{ ...change, op: "op-2", id: "gone" }] })).toEqual({ stale: ["op-2"], unlinked: [], moved: [] });
  });

  test("a change to another desktop's session goes out to this host's clients as closeChange", async () => {
    const change = { op: "op-x", hostId: aId, id: "elsewhere", guard: 1, order: 1, closedAt: 1, lastActivity: 1 };
    const mark = onB.mark();
    expect(await onB.call("replicas.apply", { changes: [change] })).toEqual({ stale: [], unlinked: [], moved: [] });
    const event = await onB.event("closeChange", (e) => e.type === "closeChange", mark);
    expect(event.change).toMatchObject({ op: "op-x", hostId: aId, id: "elsewhere" });
  });

  test("replicas.continue makes a local session from the other host's checkpoint, once", async () => {
    // Both hosts' repositories start with a commit that is the same when made in the same second.
    git(b.work, "commit", "-q", "--allow-empty", "-m", "only on beta");
    git(b.work, "config", "core.autocrlf", "false");
    const project = await onB.call("projects.add", { path: b.work });
    const source = await eventually("B to hold A's checkpoint", async () => {
      await onB.call("peers.sync");
      const rows = (await onB.call("replicas.list", { known: {} })).rows;
      return rows.find((r: Json) => r.id === thread.id && r.checkpoint);
    });
    const request = { hostId: aId, id: thread.id, version: source.checkpoint.version, projectId: project.id };
    const warned = await onB.call("replicas.continue", request);
    expect(warned.warning).toContain(`Continue in ${b.work}?`);
    await refuses(onB.call("replicas.continue", { ...request, projectId: null }), "conflict", "Choose a trusted project on the destination.");
    // Before the continuation: once A hears of it, A deletes its copy and the answer is that instead.
    await refuses(onB.call("replicas.continue", { ...request, version: 999 }), "conflict", "The checkpoint changed. Try again.");
    const made = await onB.call("replicas.continue", { ...request, confirmed: true });
    expect(made.thread).toMatchObject({ cwd: b.work, projectId: project.id });
    expect(await onB.call("replicas.continue", { ...request, confirmed: true })).toMatchObject({ thread: { id: made.thread.id } });
    const detail = await onB.call("threads.get", { id: made.thread.id });
    expect(detail.entries[0]).toEqual({ User: "shared history" });
    expect(detail.entries.at(-1).Notice.text).toBe(`Continued from alpha in work.`);
    await refuses(onB.call("replicas.continue", { ...request, projectId: "nope" }), "conflict", "Choose a trusted project on the destination.");
    await refuses(onB.call("replicas.continue", { ...request, id: "nope" }), "conflict", "Sync this session first.");
  });

  test("replicas.continue keeps a session with no project as one, once", async () => {
    const chat = await onA.call("threads.create", { cwd: null, harness: "claude", prompt: "just talking", attachments: [], side: false, worktree: false });
    await onA.call("threads.get", { id: chat.id });
    await onA.until("its turn to end", () => onA.threads[chat.id]?.status === "idle" && onA.states[chat.id]?.turns?.length === 1);
    const source = await eventually("B to hold its checkpoint", async () => {
      await onB.call("peers.sync");
      const rows = (await onB.call("replicas.list", { known: {} })).rows;
      return rows.find((r: Json) => r.id === chat.id && r.checkpoint);
    });
    expect(source.summary.projectId).toBeNull();
    const request = { hostId: aId, id: chat.id, version: source.checkpoint.version, projectId: null };
    const made = await onB.call("replicas.continue", request);
    expect(made.thread.projectId).toBeNull();
    expect(made.thread.cwd).toContain(join("chats", made.thread.id));
    expect(await onB.call("replicas.continue", request)).toMatchObject({ thread: { id: made.thread.id } });
    const detail = await onB.call("threads.get", { id: made.thread.id });
    expect(detail.entries[0]).toEqual({ User: "just talking" });
    expect(detail.entries.at(-1).Notice.text).toBe("Continued from alpha.");
    // Hearing of it, the first host deletes its own copy, whichever client or host brings the news.
    const row = (await onB.call("replicas.list", { known: {} })).rows.find((r: Json) => r.id === made.thread.id);
    expect(await onA.call("replicas.apply", { rows: [{ ...row, checkpoint: undefined }] })).toMatchObject({ moved: [chat.id] });
    await refuses(onA.call("threads.get", { id: chat.id }), "not_found", /.+/);
    expect((await onB.call("threads.get", { id: made.thread.id })).entries[0]).toEqual({ User: "just talking" });
  });
});

describe("unlinking", () => {
  test("peers.unlink removes the link on both ends and revokes the tokens", async () => {
    await link();
    const token = tokenFor(b, aId);
    expect(await onB.call("peers.unlink", { hostId: aId })).toBeNull();
    expect(await onB.call("peers.list")).toEqual([]);
    await eventually("A to forget B", async () => (await onA.call("peers.list")).length === 0);
    // A was removed, so it left: it says so to the tokens it had given out.
    expect((await post(a, "/peer-code", {}, token)).status).toBe(410);
    expect(await onB.call("peers.unlink", { hostId: "nobody" })).toBeNull();
  });

  test("unlinking from the side that was linked to revokes both tokens too", async () => {
    await link();
    const [fromB, fromA] = [tokenFor(b, aId), tokenFor(a, bId)];
    await onA.call("peers.unlink", { hostId: bId });
    await eventually("B to forget A", async () => (await onB.call("peers.list")).length === 0);
    expect((await post(a, "/peer-code", {}, fromB)).status).toBe(401);
    expect((await post(b, "/peer-code", {}, fromA)).status).toBe(410);
  });

  test("peers.list is empty and peers.sync does nothing without a peer", async () => {
    expect(await onB.call("peers.sync")).toEqual([]);
  });
});
