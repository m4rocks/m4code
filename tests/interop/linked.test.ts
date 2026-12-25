// The old Rust host and the new TypeScript host paired as linked desktops, linking in both directions.

import { describe, expect, test } from "vite-plus/test";

import type { Client, Json } from "../contract/lib/client.ts";
import { CONFIGURED, SKIP_REASON } from "./lib/env.ts";
import { eventually, InteropHost } from "./lib/host.ts";

const skipped = !CONFIGURED;

type Direction = "old-links-new" | "new-links-old";
const directions: Direction[] = ["new-links-old", "old-links-new"];

async function approve(client: Client, work: string, text: string): Promise<Json> {
  const thread = await client.create(work);
  await client.send(thread.id, text);
  const request = await client.pendingOf(thread.id, "permission");
  await client.call("approval.respond", { threadId: thread.id, requestId: request.id, optionId: "allow" });
  await client.replied(thread.id, "wrote it");
  return thread;
}

async function snapshotText(host: InteropHost, client: Client, owner: string, id: string): Promise<Json[]> {
  const row = await eventually(
    `a replica of ${id} on ${host.name}`,
    async () => {
      const list = await client.call("replicas.list", { known: {} });
      return list.rows.find((r: Json) => r.hostId === owner && r.id === id && r.checkpoint);
    },
    30_000,
  );
  const hashes = row.checkpoint.blocks as string[];
  const blocks = await Promise.all(hashes.map((hash) => client.call("replicas.block", { hash })));
  return JSON.parse(blocks.join("")) as Json[];
}

describe.skipIf(skipped)(`old and new hosts linked (${SKIP_REASON})`, () => {
  test.each(directions)("%s: pairing, session list and updates, reading, messages, permissions, copies, relink, restart and unlink", async (direction) => {
    const old = await InteropHost.start("old", { name: "old-desk" });
    const fresh = await InteropHost.start("new", { name: "new-desk" });
    let oldClient = await old.connect();
    let newClient = await fresh.connect();
    const oldId = oldClient.welcome.host.environmentId as string;
    const newId = newClient.welcome.host.environmentId as string;
    const linker =
      direction === "new-links-old"
        ? { from: fresh, client: newClient, to: old, toId: oldId, name: "old-desk" }
        : { from: old, client: oldClient, to: fresh, toId: newId, name: "new-desk" };

    const link = async () => {
      const toClient = linker.to === old ? oldClient : newClient;
      const { code } = await toClient.call("devices.pair");
      const summary = await linker.client.call("peers.link", { address: linker.to.address, code: `${code.slice(0, 3)} ${code.slice(3)}` });
      expect(summary).toMatchObject({ hostId: linker.toId, hostName: linker.name, address: linker.to.http, linked: true });
      for (const [host, client, peerId] of [[old, oldClient, newId], [fresh, newClient, oldId]] as const) {
        await eventually(`${host.name} to list its peer`, async () => (await client.call("peers.list")).some((p: Json) => p.hostId === peerId && p.linked));
      }
    };
    await link();

    // Pairing gave each host a peer device; the two are linked both ways.
    for (const [client, peerName] of [[oldClient, "new-desk"], [newClient, "old-desk"]] as const) {
      const peerDevices = (await client.call("devices.list")).filter((d: Json) => d.peerLink);
      expect(peerDevices.map((d: Json) => d.name)).toEqual([`Peer · ${peerName}`]);
    }

    // Shared settings cross over both ways.
    await oldClient.call("settings.set", { path: "client.theme", value: "midnight" });
    await eventually("the theme on the new host", async () => (await newClient.call("settings.get")).client?.theme === "midnight", 20_000);
    await newClient.call("settings.set", { path: "client.theme", value: "dawn" });
    await eventually("the theme on the old host", async () => (await oldClient.call("settings.get")).client?.theme === "dawn", 20_000);

    // A conversation and a permission request on each host.
    const oldThread = await oldClient.chat(old.work, "from the old host");
    const oldApproved = await approve(oldClient, old.work, "please approve this on old");
    const newThread = await newClient.chat(fresh.work, "from the new host");
    const newApproved = await approve(newClient, fresh.work, "please approve this on new");
    expect(oldClient.text(oldApproved.id)).toContain("wrote it");
    expect(newClient.text(newApproved.id)).toContain("wrote it");

    // Session lists travel on sync, and a client on the other side hears a peers event.
    for (const [publisher, publisherClient, receiverClient, threads] of [
      [old, oldClient, newClient, [oldThread.id, oldApproved.id]],
      [fresh, newClient, oldClient, [newThread.id, newApproved.id]],
    ] as const) {
      const mark = receiverClient.mark();
      await publisherClient.call("peers.sync");
      await eventually(
        `${publisher.name}'s sessions on the other host`,
        async () => (await receiverClient.call("peers.list")).some((p: Json) => p.linked && threads.every((id) => p.threads.some((t: Json) => t.id === id))),
        20_000,
      );
      // The already-connected client heard the updated list as a peers event.
      await eventually(
        "a peers event with the sessions",
        () =>
          receiverClient.events
            .slice(mark)
            .some((e: Json) => e.type === "peers" && e.peers.some((p: Json) => p.linked && threads.every((id) => p.threads.some((t: Json) => t.id === id)))),
        20_000,
      );
    }

    // Session copies: each host pulls the other's settled conversations with their blocks.
    for (const [receiver, receiverClient, ownerId, threadId, prompt] of [
      [fresh, newClient, oldId, oldThread.id, "from the old host"],
      [old, oldClient, newId, newThread.id, "from the new host"],
    ] as const) {
      await receiverClient.call("peers.sync");
      const entries = await snapshotText(receiver, receiverClient, ownerId, threadId);
      expect(entries.map((item) => item[0])).toContainEqual({ User: prompt });
      expect(entries.map((item) => item[0])).toContainEqual({ Agent: `ok: ${prompt}` });
    }
    const oldEntries = await snapshotText(fresh, newClient, oldId, oldApproved.id);
    expect(JSON.stringify(oldEntries)).toContain("wrote it");

    // One side restarts on its folder: the link, sessions and copies survive, and both hosts still sync.
    const restarted = direction === "new-links-old" ? fresh : old;
    const stayed = restarted === fresh ? old : fresh;
    const stayedClient = restarted === fresh ? oldClient : newClient;
    await restarted.stop();
    await restarted.boot();
    if (restarted === fresh) newClient = await fresh.connect();
    else oldClient = await old.connect();
    const restartedClient = restarted === fresh ? newClient : oldClient;
    await eventually(
      `${restarted.name} after restart lists ${stayed.name}`,
      async () => (await restartedClient.call("peers.list")).some((p: Json) => p.hostId === (stayed === old ? oldId : newId) && p.linked),
      20_000,
    );
    await restartedClient.call("peers.sync");
    await stayedClient.call("peers.sync");
    const afterRestart = restarted === fresh ? oldThread.id : newThread.id;
    const restartedEntries =
      restarted === fresh
        ? await snapshotText(fresh, restartedClient, oldId, afterRestart)
        : await snapshotText(old, restartedClient, newId, afterRestart);
    expect(restartedEntries.length).toBeGreaterThan(0);

    // Unlink from the linking side forgets both ends and revokes the peer's tokens.
    const peerId = restarted === fresh ? oldId : newId;
    const peerToken = stayed.db((db) => {
      const row = db.prepare("SELECT token FROM peers WHERE host_id = ?").get(restarted === fresh ? newId : oldId) as { token: string } | undefined;
      return row?.token ?? null;
    });
    await restartedClient.call("peers.unlink", { hostId: peerId });
    await eventually(
      "both ends to forget the link",
      async () => (await oldClient.call("peers.list")).length === 0 && (await newClient.call("peers.list")).length === 0,
      20_000,
    );
    if (peerToken !== null) {
      const refused = await stayed.fetch("/peer-code", {
        method: "POST",
        token: peerToken,
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      expect(refused.status).toBe(401);
    }

    // Relink, in the other direction this time, works and syncs sessions again.
    const relinkFrom =
      direction === "new-links-old"
        ? { client: oldClient, to: fresh, toClient: newClient }
        : { client: newClient, to: old, toClient: oldClient };
    const { code } = await relinkFrom.toClient.call("devices.pair");
    await relinkFrom.client.call("peers.link", { address: relinkFrom.to.address, code });
    await eventually(
      "both ends linked again",
      async () =>
        (await oldClient.call("peers.list")).some((p: Json) => p.hostId === newId && p.linked) &&
        (await newClient.call("peers.list")).some((p: Json) => p.hostId === oldId && p.linked),
      20_000,
    );

    await oldClient.close();
    await newClient.close();
  }, 180_000);
});
