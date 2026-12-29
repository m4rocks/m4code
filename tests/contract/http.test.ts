// Every HTTP route beside `/ws` that a client uses: the descriptor, pairing, attachments, images, the updater, CORS.

import { mkdirSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { beforeAll, describe, expect, test } from "vite-plus/test";

import { type Client, type Json } from "./lib/client.ts";
import { Host, tempDir, remove } from "./lib/host.ts";
import { raw } from "./lib/http.ts";

let host: Host;
let client: Client;
beforeAll(async () => {
  host = await Host.start();
  client = await host.connect();
});

const upload = (body: string | Buffer, headers: Record<string, string> = {}, token?: string | null) =>
  host.fetch("/attachments", { method: "POST", body: body as BodyInit, headers, token });

describe("descriptor", () => {
  test("needs no auth", async () => {
    const response = await host.fetch("/.well-known/m4code/host", { token: null });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ protocolVersion: 2, hostName: "contract-host", pairingOpen: false });
  });

  test("an unknown path is 404", async () => {
    expect((await host.fetch("/nothing")).status).toBe(404);
  });

  test("the wrong method on a route is 405", async () => {
    expect((await host.fetch("/pair")).status).toBe(405);
  });
});

describe("the auth probe", () => {
  test("answers 204 for a valid token, whichever device holds it", async () => {
    expect((await host.fetch("/.well-known/m4code/auth")).status).toBe(204);
    const device = await host.pair("probe-phone");
    expect((await host.fetch("/.well-known/m4code/auth", { token: device.token })).status).toBe(204);
  });

  test("answers 401 with no token, a bad one, or a revoked one", async () => {
    const none = await host.fetch("/.well-known/m4code/auth", { token: null });
    expect([none.status, await none.text()]).toEqual([401, "Pair this device first."]);
    const bad = await host.fetch("/.well-known/m4code/auth", { token: "bad" });
    expect([bad.status, await bad.text()]).toEqual([401, "This device is not paired, or its pairing was revoked."]);
    const device = await host.pair("probe-revoked");
    await client.call("devices.revoke", { id: device.id });
    expect((await host.fetch("/.well-known/m4code/auth", { token: device.token })).status).toBe(401);
  });

  test("reads the cookie, and answers a cross-origin bearer probe with the CORS headers", async () => {
    const cookied = await raw(host.address, "/.well-known/m4code/auth", { Cookie: `m4code_token=${host.token}` });
    expect(cookied.status).toBe(204);
    const probe = await raw(host.address, "/.well-known/m4code/auth", { Origin: "https://code.m4.rocks", Authorization: `Bearer ${host.token}` });
    expect(probe.status).toBe(204);
    expect(probe.headers["access-control-allow-origin"]).toBe("https://code.m4.rocks");
    expect(probe.headers["access-control-allow-credentials"]).toBe("true");
    const stranger = await raw(host.address, "/.well-known/m4code/auth", { Origin: "https://code.m4.rocks", Authorization: "Bearer bad" });
    expect(stranger.status).toBe(401);
    expect(stranger.headers["access-control-allow-origin"]).toBe("https://code.m4.rocks");
  });

  test("takes GET and HEAD only", async () => {
    const response = await raw(host.address, "/.well-known/m4code/auth", {}, "POST");
    expect(response.status).toBe(405);
    expect(response.headers["allow"]).toBe("GET,HEAD");
  });
});

describe("attachments", () => {
  test("an upload answers its Attachment and a download gives the same bytes back", async () => {
    const bytes = Buffer.from([0, 1, 2, 255, 10, 13]);
    const response = await upload(bytes, { "content-type": "image/png", "x-file-name": "my%20shot+1.png" });
    expect(response.status).toBe(200);
    const attachment = await response.json() as Json;
    expect(attachment).toEqual({ id: expect.stringMatching(/^[0-9a-f-]{36}$/), name: "my shot 1.png", mime: "image/png", bytes: 6 });
    const got = await host.fetch(`/attachments/${attachment.id}`);
    expect(got.status).toBe(200);
    expect(Buffer.from(await got.arrayBuffer())).toEqual(bytes);
    expect(got.headers.get("content-type")).toBe("image/png");
    // Form-encoded, the way it came in.
    expect(got.headers.get("x-file-name")).toBe("my+shot+1.png");
    expect(got.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
  });

  test("without a name or type: `file` and octet-stream", async () => {
    const attachment = await (await upload(Buffer.from("abc"))).json() as Json;
    expect(attachment).toMatchObject({ name: "file", mime: "application/octet-stream", bytes: 3 });
  });

  test("the bytes are stored once under their SHA-256, whatever the upload count", async () => {
    const bytes = "stored once";
    const sha = createHash("sha256").update(bytes).digest("hex");
    const [a, b] = [await (await upload(bytes)).json() as Json, await (await upload(bytes)).json() as Json];
    expect(a.id).not.toBe(b.id);
    expect(readdirSync(join(host.data, "blobs")).filter((name) => name.startsWith(sha))).toEqual([sha]);
  });

  test("an upload without auth is 401, with a bad token too", async () => {
    const none = await upload("x", {}, null);
    expect([none.status, await none.text()]).toEqual([401, "Pair this device first."]);
    const bad = await upload("x", {}, "bad");
    expect([bad.status, await bad.text()]).toEqual([401, "This device is not paired, or its pairing was revoked."]);
  });

  test("an upload's token is not read from the query", async () => {
    const response = await host.fetch(`/attachments?token=${host.token}`, { method: "POST", body: "x", token: null });
    expect(response.status).toBe(401);
  });

  test("a read-only device may download but not upload", async () => {
    const device = await host.pair("reader", ["read"]);
    const refused = await upload("x", {}, device.token);
    expect([refused.status, await refused.text()]).toEqual([403, "This device may not do that."]);
    const attachment = await (await upload("shared")).json() as Json;
    expect((await host.fetch(`/attachments/${attachment.id}`, { token: device.token })).status).toBe(200);
  });

  test("a download takes the token from the query or the cookie", async () => {
    const attachment = await (await upload("q")).json() as Json;
    expect((await host.fetch(`/attachments/${attachment.id}?token=${host.token}`, { token: null })).status).toBe(200);
    const byCookie = await host.fetch(`/attachments/${attachment.id}`, { token: null, headers: { cookie: `m4code_token=${host.token}` } });
    expect(byCookie.status).toBe(200);
    expect((await host.fetch(`/attachments/${attachment.id}`, { token: null })).status).toBe(401);
  });

  test("an unknown id is 404", async () => {
    const response = await host.fetch("/attachments/nope");
    expect([response.status, await response.text()]).toEqual([404, "No such attachment."]);
  });

  test("an attachment whose bytes are gone is 410", async () => {
    const bytes = "soon gone " + Math.random();
    const attachment = await (await upload(bytes)).json() as Json;
    unlinkSync(join(host.data, "blobs", createHash("sha256").update(bytes).digest("hex")));
    const response = await host.fetch(`/attachments/${attachment.id}`);
    expect([response.status, await response.text()]).toEqual([410, "That attachment expired."]);
  });

  test("a sent message keeps the ids of its files, and the agent gets its turn", async () => {
    const attachment = await (await upload("notes", { "content-type": "text/plain", "x-file-name": "notes.txt" })).json() as Json;
    const thread = await client.create(host.work);
    await client.send(thread.id, "read this", { attachments: [attachment.id] });
    await client.replied(thread.id, "ok: read this");
    const at = client.entries[thread.id].findIndex((e) => e.User === "read this");
    expect(await client.call("threads.entryAttachments", { id: thread.id, entryIndex: at })).toEqual([attachment.id]);
    expect(await client.call("threads.entryAttachments", { id: thread.id, entryIndex: 99 })).toEqual([]);
    // A fork keeps the files, also once the session it came from is gone.
    const fork = await client.call("threads.fork", { id: thread.id, entryIndex: at });
    await client.call("threads.delete", { id: thread.id });
    const [kept] = await client.call("threads.entryAttachments", { id: fork.id, entryIndex: at });
    // The fork has records of its own for the same bytes.
    expect(kept).not.toBe(attachment.id);
    expect(await (await host.fetch(`/attachments/${kept}`)).text()).toBe("notes");
  });

  test("a rewind that cuts a message lets go of its files", async () => {
    const attachment = await (await upload("cut me")).json() as Json;
    const thread = await client.chat(host.work);
    await client.send(thread.id, "with a file", { attachments: [attachment.id] });
    await client.replied(thread.id, "ok: with a file");
    const at = client.entries[thread.id].findIndex((e) => e.User === "with a file");
    const mark = client.mark();
    await client.call("threads.rewind", { id: thread.id, ordinal: 2, files: false });
    await client.event("the cut", (e) => e.type === "truncate" && e.threadId === thread.id, mark);
    expect(await client.call("threads.entryAttachments", { id: thread.id, entryIndex: at })).toEqual([]);
  });
});

describe("/files/image", () => {
  const image = (path: string, init: Parameters<Host["fetch"]>[1] = {}) => host.fetch(`/files/image?path=${encodeURIComponent(path)}`, init);
  const file = (name: string, text = "pixels") => {
    const path = join(host.work, name);
    writeFileSync(path, text);
    return path;
  };

  for (const [name, mime] of [["a.png", "image/png"], ["a.JPG", "image/jpeg"], ["a.jpeg", "image/jpeg"], ["a.gif", "image/gif"],
    ["a.webp", "image/webp"], ["a.bmp", "image/bmp"], ["a.ico", "image/x-icon"], ["a.avif", "image/avif"], ["a.svg", "image/svg+xml"]]) {
    test(`${name} is served as ${mime}, sandboxed`, async () => {
      const response = await image(file(name));
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe(mime);
      expect(response.headers.get("content-security-policy")).toBe("sandbox");
      expect(await response.text()).toBe("pixels");
    });
  }

  test("a file that is no image is 415", async () => {
    const response = await image(file("a.txt"));
    expect([response.status, await response.text()]).toEqual([415, "Not a supported image file."]);
  });

  test("a missing image, or a folder named like one, is 404", async () => {
    mkdirSync(join(host.work, "folder.png"));
    for (const path of [join(host.work, "gone.png"), join(host.work, "folder.png")]) {
      const response = await image(path);
      expect([response.status, await response.text()]).toEqual([404, "Image not found."]);
    }
  });

  test("an image outside every project is served, unlike other files", async () => {
    const dir = tempDir();
    try {
      writeFileSync(join(dir, "shot.png"), "x");
      expect((await image(join(dir, "shot.png"))).status).toBe(200);
    } finally {
      remove(dir);
    }
  });

  test.skipIf(process.platform !== "win32")("an image in a system folder is 403", async () => {
    const response = await image("C:\\Windows\\nothing.png");
    expect([response.status, await response.text()]).toEqual([403, "That path is outside what this host can open."]);
  });

  test("needs auth, from the header or the query", async () => {
    const path = file("b.png");
    expect((await image(path, { token: null })).status).toBe(401);
    expect((await host.fetch(`/files/image?token=${host.token}&path=${encodeURIComponent(path)}`, { token: null })).status).toBe(200);
  });

  test("without a path it is 400", async () => {
    expect((await host.fetch("/files/image")).status).toBe(400);
  });
});

describe("/desktop-update", () => {
  const update = (headers: Record<string, string> = {}, token?: string | null) => host.fetch("/desktop-update", { method: "POST", headers, token });

  test("refused for a browser origin, a cookie, no token, a wrong token and a paired device", async () => {
    const device = await host.pair("updater");
    for (const response of [
      await update({ origin: host.http }),
      await update({ cookie: `m4code_token=${host.token}` }),
      await update({}, null),
      await update({}, "nope"),
      await update({}, device.token),
    ]) expect(response.status).toBe(403);
    // Still up.
    expect(await client.call("ping")).toBe("pong");
  });

  test("409 while a turn is running, and while a terminal is open", async () => {
    const thread = await client.create(host.work);
    await client.busy(thread.id);
    expect((await update()).status).toBe(409);
    await client.release(thread.id);
    await client.replied(thread.id, "wrote it");
    const { id } = await client.call("terminal.open", { cwd: host.work, cols: 80, rows: 24 });
    expect((await update()).status).toBe(409);
    await client.call("terminal.close", { id });
  });
});

describe("cross-origin and proxies", () => {
  test("a preflight mirrors the origin, allows credentials and the file-name header", async () => {
    const response = await raw(host.address, "/attachments", { Origin: "https://web.example", "Access-Control-Request-Method": "POST" }, "OPTIONS");
    expect(response.headers["access-control-allow-origin"]).toBe("https://web.example");
    expect(response.headers["access-control-allow-credentials"]).toBe("true");
    expect(response.headers["access-control-allow-methods"]).toBe("GET,POST,OPTIONS");
    expect(response.headers["access-control-allow-headers"]).toBe("authorization,content-type,x-file-name");
    expect(response.headers["access-control-allow-private-network"]).toBeUndefined();
  });

  test("a private-network preflight is answered for", async () => {
    const response = await raw(host.address, "/attachments", { Origin: "https://web.example", "Access-Control-Request-Method": "POST", "Access-Control-Request-Private-Network": "true" }, "OPTIONS");
    expect(response.headers["access-control-allow-private-network"]).toBe("true");
  });

  test("a response exposes the file name to the page", async () => {
    const response = await raw(host.address, "/.well-known/m4code/host", { Origin: "https://web.example" });
    expect(response.headers["access-control-expose-headers"]).toBe("x-file-name");
  });

  for (const header of ["Forwarded", "X-Forwarded-For", "X-Forwarded-Host", "X-Forwarded-Proto", "Tailscale-User-Login"]) {
    test(`with remote access off, a request carrying ${header} is 403`, async () => {
      const response = await raw(host.address, "/.well-known/m4code/host", { [header]: "x" });
      expect(response.status).toBe(403);
    });
  }
});
