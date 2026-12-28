import { createHash } from "node:crypto";
import { writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";

import { Effect } from "effect";
import { afterEach, expect, test } from "vite-plus/test";

import type { CloseChange } from "@/protocol/CloseChange";
import type { Replica } from "@/protocol/Replica";

import { commitAll, repo, write } from "../git/test-repo.ts";
import { closeTestHosts, testHost } from "../test-host.ts";
import { createNetwork } from "./network.ts";
import { createReplication, checkout } from "./replication.ts";
import { failure } from "../base/errors.ts";

afterEach(closeTestHosts);
async function setup() {
  const a = await testHost();
  const b = await testHost();
  b.host.db.upsertPeer({
    hostId: a.host.environmentId,
    hostName: "A",
    address: "http://127.0.0.1:1",
    token: "token",
    returnDeviceId: null,
    lastReachedAt: null,
    lastError: null,
  });
  const t = a.add({ status: "idle" });
  a.host.db.saveEntries(t.id, [[0, { User: "original" }]], 1);
  const ra = createReplication(a.host);
  const rb = createReplication(b.host);
  const close = (row: Replica): CloseChange => ({
    hostId: row.hostId,
    id: row.id,
    guard: row.guard,
    order: 1,
    op: "close",
    closedAt: 12,
    lastActivity: row.summary!.lastActivity,
  });
  return { a, b, t, ra, rb, close };
}
test("relay accepts late undo once; overwrite invalidates close and tombstones win", async () => {
  const { a, b, t, ra, rb, close } = await setup();
  const row = (await Effect.runPromise(ra.inventory({}))).rows[0]!;
  const edit = close(row);
  await Effect.runPromise(rb.apply({ rows: [row], changes: [edit, edit] }));
  expect(b.events.filter((e) => e.type === "closeChange")).toHaveLength(1);
  const phone = (await Effect.runPromise(rb.inventory({}))).changes;
  await Effect.runPromise(ra.apply({ changes: phone }));
  await Effect.runPromise(ra.apply({ changes: phone }));
  expect(a.host.db.thread(t.id)?.closedAt).not.toBe(null);
  const closed = (await Effect.runPromise(ra.inventory({}))).rows[0]!;
  await Effect.runPromise(rb.apply({ rows: [closed], changes: [{ ...edit, order: 2, op: "undo", closedAt: null }] }));
  await Effect.runPromise(ra.apply({ changes: (await Effect.runPromise(rb.inventory({}))).changes }));
  await Effect.runPromise(ra.apply({ changes: [edit] }));
  expect(a.host.db.thread(t.id)?.closedAt).toBe(null);
  a.host.db.saveEntries(t.id, [[0, { Agent: "replacement" }]], 1);
  expect(await Effect.runPromise(ra.apply({ changes: [{ ...edit, order: 3, op: "late" }] }))).toHaveProperty("stale", ["late"]);
  a.host.db.deleteThread(t.id);
  await Effect.runPromise(rb.apply(await Effect.runPromise(ra.inventory({}))));
  await Effect.runPromise(rb.apply({ rows: [row] }));
  expect((await Effect.runPromise(rb.inventory({}))).rows[0]?.summary).toBe(null);
});

test("a relayed snooze reaches the owner and replaces a close, but never a reader too old for it", async () => {
  const { a, b, t, ra, rb, close } = await setup();
  const until = Date.now() + 60_000;
  a.host.db.setStamp(t.id, "closed", 5);
  const row = (await Effect.runPromise(ra.inventory({}))).rows[0]!;
  const edit = { ...close(row), closedAt: null, snoozedUntil: until };
  await Effect.runPromise(rb.apply({ rows: [row], changes: [edit] }));
  const read = async (body: object) =>
    ((await Effect.runPromise(rb.peerRead(a.host.environmentId, { method: "list", known: {}, protocolVersion: 2, ...body }))) as { changes: CloseChange[] }).changes;
  b.host.db.upsertPeer({ ...b.host.db.peer(a.host.environmentId)!, returnDeviceId: null });
  expect(await read({})).toEqual([]);
  const changes = await read({ snoozes: true });
  expect(changes).toEqual([edit]);
  await Effect.runPromise(ra.apply({ changes }));
  expect(a.host.db.thread(t.id)).toMatchObject({ closedAt: null, snoozedUntil: until });
  const snoozed = (await Effect.runPromise(ra.inventory({}))).rows[0]!;
  await Effect.runPromise(ra.apply({ changes: [{ ...edit, order: 2, op: "wake", guard: snoozed.guard, snoozedUntil: 0 }] }));
  expect(a.host.db.thread(t.id)?.snoozedUntil).toBe(null);
  // Never both, whatever a sender says.
  const woken = (await Effect.runPromise(ra.inventory({}))).rows[0]!;
  await Effect.runPromise(ra.apply({ changes: [{ ...edit, order: 3, op: "both", guard: woken.guard, closedAt: 7 }] }));
  expect(a.host.db.thread(t.id)?.snoozedUntil).toBe(null);
});

test("a pull asks for snoozes", async () => {
  const { a, b, ra } = await setup();
  const bodies: unknown[] = [];
  const pulling = createReplication(b.host, {
    transport: {
      request: (_method, _url, _token, body) => {
        bodies.push(body);
        return ra.peerRead(b.host.environmentId, body).pipe(Effect.mapError((e) => failure(e.message)));
      },
    },
  });
  await Effect.runPromise(pulling.pull(b.host.db.peer(a.host.environmentId)!));
  expect(bodies[0]).toMatchObject({ method: "list", snoozes: true });
});

test("direct pull fetches only the linked sender and publishes complete history", async () => {
  const { a, b, t, ra } = await setup();
  const seen: string[] = [];
  const rb = createReplication(b.host, {
    transport: {
      request: (_method, url, token, body) => {
        seen.push(url);
        expect(token).toBe("token");
        return ra.peerRead(b.host.environmentId, body).pipe(Effect.mapError((e) => failure(e.message)));
      },
    },
  });
  await Effect.runPromise(rb.pull(b.host.db.peer(a.host.environmentId)!));
  const rows = (await Effect.runPromise(rb.inventory({}))).rows;
  expect(rows).toHaveLength(1);
  expect(rows[0]?.id).toBe(t.id);
  expect(rows[0]?.checkpoint?.version).toBe(rows[0]?.contentVersion);
  expect(seen).toHaveLength(3);
  expect(seen.every((url) => url.endsWith("/session-sync/v2"))).toBe(true);
  expect(b.agents).toEqual([]);
});

test("a controlled peer cannot have a session here deleted by claiming to continue it", async () => {
  const { a, b, t, ra } = await setup();
  const { hostId, ...link } = b.host.db.peer(a.host.environmentId)!;
  a.host.db.upsertPeer({ ...link, hostId: b.host.environmentId, hostName: "B" });
  const [own] = (await Effect.runPromise(ra.inventory({}))).rows;
  const claim = (id: string): Replica => ({
    ...own!,
    hostId: b.host.environmentId,
    hostName: "B",
    id,
    summary: { ...own!.summary!, id },
    continuedFrom: { hostId, id: t.id, version: own!.contentVersion },
  });
  const pullClaiming = (id: string) =>
    Effect.runPromise(
      createReplication(a.host, {
        transport: {
          request: (_method, _url, _token, body) =>
            (body as { method: string }).method === "list"
              ? Effect.succeed({ heads: {}, rows: [claim(id)], changes: [] })
              : Effect.fail(failure("no")),
        },
      }).pull(a.host.db.peer(b.host.environmentId)!),
    );
  const network = createNetwork({ db: a.host.db, environmentId: a.host.environmentId });

  network.setAccess(b.host.environmentId, "B", "controlled");
  await pullClaiming("forged");
  expect(a.host.db.thread(t.id)).not.toBe(null);

  // The same claim from a full computer is how a move is heard of.
  network.setAccess(b.host.environmentId, "B", "full");
  await pullClaiming("moved");
  expect(a.host.db.thread(t.id)).toBe(null);
});

test("missing blocks roll back; a continuation is idempotent even after a newer checkpoint", async () => {
  const { a, b, t, ra, rb, close } = await setup();
  const control = b.add({ status: "idle" });
  const edit = close((await Effect.runPromise(rb.inventory({}))).rows.find((r) => r.id === control.id)!);
  a.host.db.saveEntries(t.id, [[1, { Agent: "📱".repeat(100000) }]], 2);
  const version = (await Effect.runPromise(ra.inventory({}))).rows[0]!.contentVersion;
  const cp = await Effect.runPromise(ra.snapshot(t.id, version));
  expect(cp.blocks.length).toBeGreaterThan(1);
  const rows = (await Effect.runPromise(ra.inventory({}))).rows;
  const batch = { rows, changes: [edit] };
  expect(await Effect.runPromise(rb.apply(batch).pipe(Effect.result))).toMatchObject({
    _tag: "Failure",
    failure: { code: "conflict" },
  });
  expect((await Effect.runPromise(rb.inventory({}))).rows).toHaveLength(1);
  expect(b.host.db.thread(control.id)?.closedAt).toBe(null);
  for (const hash of cp.blocks) await Effect.runPromise(rb.upload(hash, await Effect.runPromise(ra.block(hash))));
  await Effect.runPromise(rb.apply(batch));
  expect(b.host.db.thread(control.id)?.closedAt).not.toBe(null);
  const projectId = b.host.db.addProject(b.folder, "project", true);
  const request = { hostId: a.host.environmentId, id: t.id, version, projectId, confirmed: true };
  const first = await Effect.runPromise(rb.continue(request));
  expect(first).toHaveProperty("thread");
  expect(await Effect.runPromise(rb.continue(request))).toEqual(first);
  if (!("thread" in first)) throw new Error("warning");
  expect(b.host.db.entries(first.thread.id)[1]).toEqual({ Agent: "📱".repeat(100000) });
  expect(b.host.db.threadMeta(first.thread.id)["seedHistory"]).toBe(true);
  expect(b.host.db.linkedSessions(first.thread.id)).toEqual([t.id]);
  b.host.db.deleteThread(first.thread.id);
  const replacement = await Effect.runPromise(rb.continue(request));
  if (!("thread" in replacement)) throw new Error("warning");
  expect(replacement.thread.id).not.toBe(first.thread.id);
  a.host.db.saveEntries(t.id, [[2, { Agent: "later" }]], 3);
  const nextVersion = (await Effect.runPromise(ra.inventory({}))).rows[0]!.contentVersion;
  const next = await Effect.runPromise(ra.snapshot(t.id, nextVersion));
  for (const hash of next.blocks) await Effect.runPromise(rb.upload(hash, await Effect.runPromise(ra.block(hash))));
  await Effect.runPromise(rb.apply({ rows: (await Effect.runPromise(ra.inventory({}))).rows }));
  expect(await Effect.runPromise(rb.continue(request))).toEqual(replacement);
  expect(b.host.db.thread(control.id)).not.toBe(null);
});

test("a newer title accepts late history but rewind and unlink discard it", async () => {
  const { a, b, t, ra, rb } = await setup();
  const version = (await Effect.runPromise(ra.inventory({}))).rows[0]!.contentVersion;
  const cp = await Effect.runPromise(ra.snapshot(t.id, version));
  const hash = cp.blocks[0]!;
  const earlier = (await Effect.runPromise(ra.inventory({}))).rows[0]!;
  a.host.db.setTitle(t.id, "newer title");
  const newer = (await Effect.runPromise(ra.inventory({}))).rows[0]!;
  delete newer.checkpoint;
  await Effect.runPromise(rb.apply({ rows: [newer] }));
  await Effect.runPromise(rb.upload(hash, await Effect.runPromise(ra.block(hash))));
  await Effect.runPromise(rb.apply({ rows: [earlier] }));
  expect((await Effect.runPromise(rb.inventory({}))).rows[0]).toMatchObject({
    summary: { title: "newer title" },
    checkpoint: { version },
  });
  a.host.db.saveEntries(t.id, [], 0);
  await Effect.runPromise(rb.apply(await Effect.runPromise(ra.inventory({}))));
  await Effect.runPromise(rb.apply({ rows: [earlier] }));
  expect((await Effect.runPromise(rb.inventory({}))).rows[0]).not.toHaveProperty("checkpoint");
  expect(await Effect.runPromise(rb.block(hash).pipe(Effect.result))).toMatchObject({ _tag: "Failure" });
  const next = await Effect.runPromise(ra.snapshot(t.id, (await Effect.runPromise(ra.inventory({}))).rows[0]!.contentVersion));
  for (const blockHash of next.blocks) await Effect.runPromise(rb.upload(blockHash, await Effect.runPromise(ra.block(blockHash))));
  await Effect.runPromise(rb.apply({ rows: (await Effect.runPromise(ra.inventory({}))).rows }));
  b.host.db.removePeer(a.host.environmentId);
  expect(await Effect.runPromise(rb.block(next.blocks[0]!).pipe(Effect.result))).toMatchObject({ _tag: "Failure" });
  expect((await Effect.runPromise(rb.inventory({}))).rows).toEqual([]);
});

test("needsYou accepts offline close but working rejection advances guard", async () => {
  const { a, t, ra, close } = await setup();
  a.host.db.setStatus(t.id, "needsYou", null, false);
  const row = (await Effect.runPromise(ra.inventory({}))).rows[0]!;
  expect(await Effect.runPromise(ra.apply({ changes: [close(row)] }))).toHaveProperty("stale", []);
  const other = a.add({ status: "working" });
  const working = (await Effect.runPromise(ra.inventory({}))).rows.find((r) => r.id === other.id)!;
  expect(await Effect.runPromise(ra.apply({ changes: [close(working)] }))).toHaveProperty("stale", ["close"]);
  expect((await Effect.runPromise(ra.inventory({}))).rows.find((r) => r.id === other.id)!.guard).toBeGreaterThan(working.guard);
});

test("peer reads only own published blocks, rejects legacy versions, bad digests and store errors", async () => {
  const { a, b, t, ra, rb } = await setup();
  const version = (await Effect.runPromise(ra.inventory({}))).rows[0]!.contentVersion;
  const cp = await Effect.runPromise(ra.snapshot(t.id, version));
  const hash = cp.blocks[0]!;
  const data = await Effect.runPromise(ra.block(hash));
  expect(await Effect.runPromise(ra.peerRead(b.host.environmentId, { protocolVersion: 2, method: "block", hash }))).toBe(data);
  await Effect.runPromise(rb.upload(hash, data));
  expect(
    await Effect.runPromise(rb.peerRead(a.host.environmentId, { protocolVersion: 2, method: "block", hash }).pipe(Effect.result)),
  ).toMatchObject({ _tag: "Failure" });
  expect(await Effect.runPromise(ra.peerRead("peer", { method: "list", known: {} }).pipe(Effect.result))).toMatchObject({
    _tag: "Failure",
    failure: { code: "unsupported", message: "Update m4code" },
  });
  expect(await Effect.runPromise(rb.upload("wrong", "data").pipe(Effect.result))).toMatchObject({
    _tag: "Failure",
    failure: { message: "Invalid conversation block." },
  });
  a.host.db.connection.exec(
    "CREATE TRIGGER reject_close BEFORE UPDATE OF closed_at ON threads BEGIN SELECT RAISE(FAIL,'write refused'); END;",
  );
  const row = (await Effect.runPromise(ra.inventory({}))).rows[0]!;
  expect(
    await Effect.runPromise(
      ra
        .apply({
          changes: [
            {
              hostId: row.hostId,
              id: row.id,
              guard: row.guard,
              order: 1,
              op: "close",
              closedAt: 1,
              lastActivity: row.summary!.lastActivity,
            },
          ],
        })
        .pipe(Effect.result),
    ),
  ).toMatchObject({ _tag: "Failure", failure: { message: expect.stringContaining("write refused") } });
  expect(a.host.db.thread(t.id)?.closedAt).toBe(null);
  expect(createHash("sha256").update(data).digest("hex")).toBe(hash);
  expect(
    await Effect.runPromise(
      ra.peerHttp({ device: null, scopes: ["orchestrate"] }, { protocolVersion: 2, method: "list", known: {} }),
    ),
  ).toEqual({ status: 403, body: null });
  const oversized = "x".repeat(256 * 1024 + 1);
  expect(
    await Effect.runPromise(rb.upload(createHash("sha256").update(oversized).digest("hex"), oversized).pipe(Effect.result)),
  ).toMatchObject({ _tag: "Failure", failure: { message: "Invalid conversation block." } });
});

test("manifest limits reject unfinished or oversized transfers and link failures roll back continuation", async () => {
  const { a, b, t, ra, rb } = await setup();
  const version = (await Effect.runPromise(ra.inventory({}))).rows[0]!.contentVersion;
  const cp = await Effect.runPromise(ra.snapshot(t.id, version));
  for (const hash of cp.blocks) await Effect.runPromise(rb.upload(hash, await Effect.runPromise(ra.block(hash))));
  const row = (await Effect.runPromise(ra.inventory({}))).rows[0]!;
  expect(
    await Effect.runPromise(
      rb
        .apply({ rows: [{ ...row, checkpoint: { ...cp, blocks: Array.from({ length: 257 }, () => cp.blocks[0]!) } }] })
        .pipe(Effect.result),
    ),
  ).toMatchObject({ _tag: "Failure", failure: { message: "Invalid checkpoint." } });
  await Effect.runPromise(rb.apply({ rows: [row] }));
  const projectId = b.host.db.addProject(b.folder, "project", true);
  b.host.db.connection.exec(
    "CREATE TRIGGER reject_link BEFORE INSERT ON thread_links BEGIN SELECT RAISE(FAIL,'link refused'); END;",
  );
  const request = { hostId: a.host.environmentId, id: t.id, version, projectId, confirmed: true };
  expect(await Effect.runPromise(rb.continue(request).pipe(Effect.result))).toMatchObject({
    _tag: "Failure",
    failure: { message: expect.stringContaining("link refused") },
  });
  expect(b.host.db.threads()).toEqual([]);
  expect(b.host.db.prepare("SELECT COUNT(*) AS n FROM continuations").get()?.["n"]).toBe(0);
});

test("fresh-session legacy metadata does not break inventory; untracked files are dirty", async () => {
  const { a, t, ra } = await setup();
  a.host.db.updateThreadMeta(t.id, (m) => {
    m["continuedFrom"] = "legacy";
  });
  expect((await Effect.runPromise(ra.inventory({}))).rows[0]).not.toHaveProperty("continuedFrom");
  const dir = await repo(join(a.folder, "git"));
  write(dir, { "tracked.txt": "one", ".gitignore": "*.log\n" });
  await commitAll(dir, "init");
  expect((await Effect.runPromise(checkout(dir))).dirty).toBe(false);
  writeFileSync(join(dir, "new.txt"), "two");
  expect((await Effect.runPromise(checkout(dir))).dirty).toBe(true);
  rmSync(join(dir, "new.txt"));
  writeFileSync(join(dir, "debug.log"), "ignored");
  expect((await Effect.runPromise(checkout(dir))).dirty).toBe(false);
  writeFileSync(join(dir, "tracked.txt"), "changed");
  expect((await Effect.runPromise(checkout(dir))).dirty).toBe(true);
});

test("apply publishes replicasChanged only when session_replicas actually changes", async () => {
  const { b, ra, rb } = await setup();
  const row = (await Effect.runPromise(ra.inventory({}))).rows[0]!;
  await Effect.runPromise(rb.apply({ rows: [row] }));
  expect(b.events.filter((e) => e.type === "replicasChanged")).toHaveLength(1);

  // Applying the same unchanged version again does not emit a redundant notification.
  await Effect.runPromise(rb.apply({ rows: [row] }));
  expect(b.events.filter((e) => e.type === "replicasChanged")).toHaveLength(1);
});

test("a session that went on elsewhere is deleted here, unless it holds something newer", async () => {
  const { a, b, t, ra, rb, close } = await setup();
  a.host.db.upsertPeer({ ...b.host.db.peer(a.host.environmentId)!, hostId: b.host.environmentId, hostName: "B" });
  const others = ["newer", "queued", "busy", "seen"].map((title) => {
    const thread = a.add({ status: "idle", title });
    a.host.db.saveEntries(thread.id, [[0, { User: title }]], 1);
    return thread;
  });
  const own = (await Effect.runPromise(ra.inventory({}))).rows;
  const projectId = b.host.db.addProject(b.folder, "project", true);
  const news: Replica[] = [];
  for (const { id, contentVersion: version } of own) {
    const cp = await Effect.runPromise(ra.snapshot(id, version));
    for (const hash of cp.blocks) await Effect.runPromise(rb.upload(hash, await Effect.runPromise(ra.block(hash))));
    await Effect.runPromise(rb.apply({ rows: [{ ...own.find((row) => row.id === id)!, checkpoint: cp }] }));
    const made = await Effect.runPromise(rb.continue({ hostId: a.host.environmentId, id, version, projectId, confirmed: true }));
    if (!("thread" in made)) throw new Error("warning");
    const row = (await Effect.runPromise(rb.inventory({}))).rows.find((one) => one.id === made.thread.id)!;
    expect(row.continuedFrom).toMatchObject({ id, version });
    news.push(row);
  }
  const [newer, queued, busy, seen] = others.map((thread) => thread.id);
  a.host.db.saveEntries(newer!, [[1, { User: "said here since" }]], 2);
  a.host.db.enqueue(queued!, { id: "q", text: "unsent", attachments: [], createdAt: 1 });
  a.host.db.setStatus(busy!, "working", null, false);
  const about = (id: string) => news.filter((row) => row.continuedFrom?.id === id);

  // The close kept for a desktop that was away comes in the same batch. It went on twice, and both are heard of at once.
  const edit = close((await Effect.runPromise(ra.inventory({}))).rows.find((row) => row.id === t.id)!);
  const [first] = about(t.id);
  const second = { ...first!, id: "second", summary: { ...first!.summary!, id: "second" } };
  const both = await Promise.all([first!, second].map((row) => Effect.runPromise(ra.apply({ rows: [row], changes: [edit] }))));
  expect(both.map(({ moved }) => moved)).toEqual([[t.id], [t.id]]);
  expect(a.host.db.thread(t.id)).toBe(null);
  expect(a.events.filter((event) => event.type === "threadRemoved")).toHaveLength(1);

  expect((await Effect.runPromise(ra.apply({ rows: [...about(newer!), ...about(queued!), ...about(busy!)] }))).moved).toEqual([]);
  for (const id of [newer!, queued!, busy!]) {
    expect(a.host.db.thread(id)).not.toBe(null);
    expect(a.host.db.linkedSessions(id)).toEqual([about(id)[0]!.id]);
  }
  // A continuation deleted before this desktop heard of it leaves the only copy alone.
  expect((await Effect.runPromise(ra.apply({ rows: about(seen!).map((row) => ({ ...row, summary: null })) }))).moved).toEqual([]);
  expect(a.host.db.thread(seen!)).not.toBe(null);
});

test.each(["controlled", "full"] as const)("how much a peer with %s access can have kept here", async (access) => {
  const { a, b, ra } = await setup();
  const { hostId } = b.host.db.peer(a.host.environmentId)!;
  createNetwork({ db: b.host.db, environmentId: b.host.environmentId }).setAccess(hostId, "A", access);
  const [real] = (await Effect.runPromise(ra.inventory({}))).rows;
  let made = 0;
  const texts = new Map<string, string>();
  /** Two new sessions at every ask, of three blocks each, and one whose title alone is larger than any real row. */
  const session = (title = "s"): Replica => {
    const id = `made-${++made}`;
    const blocks = [0, 1, 2].map((n) => {
      const data = `${id} ${n}`;
      const hash = createHash("sha256").update(data).digest("hex");
      texts.set(hash, data);
      return hash;
    });
    return { ...real!, id, version: 1, contentVersion: 1, floor: 1, summary: { ...real!.summary!, id, title }, checkpoint: { version: 1, savedAt: 1, branch: null, head: null, dirty: null, blocks } };
  };
  const rb = createReplication(b.host, {
    limits: { blocks: 12, rowsBytes: 20_000, rowBytes: 8_000 },
    transport: {
      request: (_method, _url, _token, body) => {
        const asked = body as { method: string; hash: string };
        return asked.method === "list"
          ? Effect.succeed({ heads: {}, rows: [session(), session(), session("x".repeat(9_000))], changes: [] })
          : Effect.succeed(texts.get(asked.hash));
      },
    },
  });
  for (let pull = 0; pull < 20; pull++) await Effect.runPromise(rb.pull(b.host.db.peer(hostId)!));
  const count = (sql: string) => Number(b.host.db.prepare(sql).get()!["n"]);
  const blocks = count("SELECT COUNT(*) AS n FROM session_blocks WHERE data LIKE 'made-%'");
  const bytes = count("SELECT SUM(LENGTH(data)) AS n FROM session_replicas");
  if (access === "full") {
    expect(blocks).toBe(180);
    return;
  }
  // The first sessions are here in full; then it stops.
  expect(blocks).toBe(12);
  expect(bytes).toBeGreaterThan(5_000);
  expect(bytes).toBeLessThan(25_000);
  expect(count("SELECT COUNT(*) AS n FROM session_replicas WHERE LENGTH(data) > 8000")).toBe(0);
});

test("a checkpoint of more blocks than any session has is refused before a block is asked for", async () => {
  const { a, b, ra } = await setup();
  const [real] = (await Effect.runPromise(ra.inventory({}))).rows;
  const asked: string[] = [];
  const rb = createReplication(b.host, {
    transport: {
      request: (_method, _url, _token, body) => {
        const { method } = body as { method: string };
        asked.push(method);
        if (method === "list") return Effect.succeed({ heads: {}, rows: [{ ...real!, checkpoint: undefined }], changes: [] });
        return Effect.succeed({ version: real!.contentVersion, savedAt: 1, branch: null, head: null, dirty: null, blocks: Array.from({ length: 257 }, (_, n) => String(n)) });
      },
    },
  });
  await Effect.runPromise(rb.pull(b.host.db.peer(a.host.environmentId)!));
  expect(asked).toEqual(["list", "snapshot"]);
});
