// A client speaking exactly as the old web client (src/ at dbe293bb) does against the new host: its HTTP pairing and
// attachment flows, its WebSocket URL and ping frames, and the protocol v2 calls and parameter shapes its api.ts sends.

import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, test } from "vite-plus/test";

import { eventually, InteropHost } from "./lib/host.ts";
import { CONFIGURED, SKIP_REASON } from "./lib/env.ts";
import type { Json } from "../contract/lib/client.ts";
import { upgrade } from "../contract/lib/http.ts";

const skipped = !CONFIGURED;

// Exactly the old src/runtime/rpc.ts rule for a mutating call's commandId.
const READ_VERBS = ["get", "list", "status", "diff", "read", "search", "browse", "windows", "spend", "hello", "preview", "checkpointDiff", "branches", "generateMessage", "toolImage"];
const UNREPEATABLE = new Set(["terminal.input", "terminal.resize", "lsp.send", "peers.invite"]);
const needsCommandId = (method: string): boolean => {
  const dot = method.indexOf(".");
  const verb = dot === -1 ? method : method.slice(dot + 1);
  return !method.startsWith("replicas.") && !READ_VERBS.some((read) => verb === read || verb.startsWith(read)) && !UNREPEATABLE.has(method);
};

describe.skipIf(skipped)(`old web client protocol v2 against the new host (${SKIP_REASON})`, () => {
  test("pairing, transport, every area and commandId retries behave as the old client expects", async () => {
    const host = await InteropHost.start("new", { name: "legacy-host" });
    const owner = await host.connect({ clientId: "client-owner" });

    // ---- old src/pairing/pairing.ts: isUnpaired, then POST /pair from a browser, then connect with the token ----
    const unpaired = await fetch(`${host.http}/attachments/pairing`, { method: "GET" });
    expect(unpaired.status).toBe(401);
    const { code } = await owner.call("devices.pair");
    expect(await fetch(`${host.http}/attachments/pairing`, { method: "GET", headers: { Authorization: `Bearer ${host.token}` } }).then((r) => r.status)).not.toBe(401);
    const paired = await fetch(`${host.http}/pair`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: code.replace(/\D/g, ""), name: "Safari on iOS", replaces: undefined }),
    });
    expect(paired.status).toBe(200);
    const cookie = paired.headers.get("set-cookie");
    expect(cookie).toMatch(/^m4code_token=[0-9a-f]{64}; HttpOnly; SameSite=Strict; Path=\/; Max-Age=31536000$/);
    const pairing = (await paired.json()) as { token: string; hostName: string; environmentId: string; address: string };
    expect(pairing).toMatchObject({ hostName: "legacy-host", address: host.http });
    const isUnpaired = async (token: string | null = null) => {
      const headers: Record<string, string> = token ? { Authorization: `Bearer ${token}` } : {};
      return (await fetch(`${host.http}/attachments/pairing`, { method: "GET", headers })).status === 401;
    };
    expect(await isUnpaired(pairing.token)).toBe(false);
    expect(await isUnpaired(null)).toBe(true);
    const descriptor = (await (await fetch(`${host.http}/.well-known/m4code/host`, { credentials: "omit" })).json()) as Json;
    expect(descriptor).toMatchObject({ protocolVersion: 2, hostName: "legacy-host", environmentId: pairing.environmentId, pairingOpen: false });
    expect(descriptor.address).toBe(host.http);

    // Old Connection: ?protocol=2&token=..., host.hello payload exact, Welcome fields the old store reads.
    const browser = await host.socket(pairing.token);
    const oldCall = (method: string, params: Json = {}) =>
      browser.call(method, needsCommandId(method) ? { ...params, commandId: crypto.randomUUID() } : params);
    const hello = await browser.call("host.hello", {
      clientKind: "browser",
      clientId: "old-browser-client",
      deviceName: "Safari on iOS",
      appends: true,
      lazyImages: true,
      protocolVersion: 2,
    });
    expect(hello.host.protocolVersion).toBe(2);
    expect(hello.host.environmentId).toBe(pairing.environmentId);
    for (const key of ["home", "projects", "threads", "harnesses", "usage", "settings", "peers", "seq"] as const) expect(hello).toHaveProperty(key);
    // Old check(): ping with no params and a string id.
    const pong = new Promise<string>((resolve) => {
      browser.ws.addEventListener("message", function listener(event) {
        const frame = JSON.parse(String(event.data)) as Json;
        if (frame.id === "old-ping-1") {
          browser.ws.removeEventListener("message", listener);
          resolve(JSON.stringify(frame));
        }
      });
    });
    browser.ws.send(JSON.stringify({ jsonrpc: "2.0", id: "old-ping-1", method: "ping" }));
    expect(JSON.parse(await pong)).toEqual({ jsonrpc: "2.0", id: "old-ping-1", result: "pong" });

    // ---- old api.ts call shapes ----
    const attachmentBytes = "legacy attachment";
    const uploaded = await fetch(`${host.http}/attachments`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${pairing.token}`,
        "Content-Type": "text/plain",
        "X-File-Name": encodeURIComponent("my notes + 1.txt"),
      },
      body: attachmentBytes,
    });
    expect(uploaded.status).toBe(200);
    const attachment = (await uploaded.json()) as { id: string; name: string; mime: string; bytes: number };
    expect(attachment).toEqual({ id: expect.any(String), name: "my notes + 1.txt", mime: "text/plain", bytes: attachmentBytes.length });
    const downloaded = await fetch(`${host.http}/attachments/${attachment.id}`, { headers: { Authorization: `Bearer ${pairing.token}` } });
    expect(await downloaded.text()).toBe(attachmentBytes);
    expect(new URLSearchParams(`n=${downloaded.headers.get("x-file-name") ?? ""}`).get("n")).toBe("my notes + 1.txt");

    const createId = crypto.randomUUID();
    const createParams = {
      cwd: host.work,
      harness: "claude",
      model: null,
      effort: null,
      permission: null,
      prompt: "legacy hello",
      attachments: [] as string[],
      parentId: null,
      side: false,
      worktree: false,
      commandId: createId,
    };
    const created = await browser.call("threads.create", createParams);
    // The same commandId replayed returns the first result and creates no second session.
    expect(await browser.call("threads.create", createParams)).toEqual(created);
    expect((await browser.call("threads.create", { ...createParams, prompt: "second", commandId: crypto.randomUUID() })).id).not.toBe(created.id);
    await browser.call("threads.get", { id: created.id });
    await browser.replied(created.id, "ok: legacy hello");
    const detail = await oldCall("threads.get", { id: created.id });
    await browser.call("threads.get", { id: created.id });
    expect(detail.entries).toContainEqual({ User: "legacy hello" });
    // The old composer creates a session with a permission request waiting; answer it through the old api.
    const approving = await browser.create(host.work, { prompt: "please approve this" });
    const request = await browser.pendingOf(approving.id, "permission");
    await oldCall("approval.respond", { threadId: approving.id, requestId: request.id, optionId: "allow" });
    await browser.replied(approving.id, "wrote it");
    // And a question.
    await browser.send(approving.id, "a question");
    const question = await browser.pendingOf(approving.id, "question");
    await oldCall("question.respond", { threadId: approving.id, requestId: question.id, answers: { colour: "red" } });
    await browser.replied(approving.id, "you chose red");

    // Attachments on a sent message and the old api's entryAttachments fallback.
    await oldCall("message.send", { threadId: created.id, text: "read this", attachments: [attachment.id], steer: false });
    await browser.replied(created.id, "ok: read this");
    const index = browser.entries[created.id].findIndex((entry: Json) => entry.User === "read this");
    expect(await oldCall("threads.entryAttachments", { id: created.id, entryIndex: index })).toEqual([attachment.id]);

    // Triage as old src/sessions/sessionActions.ts sends it (until omitted when undefined, move with position).
    for (const [action, extra] of [
      ["pin", {}],
      ["move", { position: 1234 }],
      ["snooze", { until: Date.now() + 60_000 }],
      ["unsnooze", {}],
      ["read", {}],
      ["unread", {}],
      ["unpin", {}],
    ] as const) {
      expect(await oldCall("threads.triage", { id: created.id, action, ...extra })).toBeNull();
    }
    expect(await oldCall("threads.rename", { id: created.id, title: "Renamed by old client" })).toBeNull();
    expect(await oldCall("threads.setOption", { id: created.id, category: "model", value: "fake-fast" })).toBeNull();
    expect(await oldCall("threads.setOption", { id: created.id, category: "model", value: "fake-default" })).toBeNull();
    expect(await oldCall("threads.setPermission", { id: created.id, permission: "auto" })).toBeNull();
    expect(await oldCall("threads.attachGithub", { id: created.id, pull: false, number: 5 })).toBeNull();
    expect(await oldCall("threads.detachGithub", { id: created.id, pull: false, number: 5 })).toBeNull();
    expect(await oldCall("threads.warm", { id: approving.id })).toBeNull();
    expect(await oldCall("threads.unsubscribe", { id: approving.id })).toBeNull();

    // Files, architecture, git and worktrees as old api.ts calls them (undefined optionals omitted by JSON.stringify).
    const file = join(host.work, "legacy-notes.txt");
    expect(await oldCall("files.write", { path: file, text: "one\n", absent: true })).toBeNull();
    expect(await oldCall("files.write", { path: file, text: "two\n", expected: "one\n" })).toBeNull();
    expect((await oldCall("files.read", { path: file })).text).toBe("two\n");
    expect(await oldCall("files.create", { path: join(host.work, "created-dir"), dir: true })).toBeNull();
    expect(await oldCall("files.create", { path: join(host.work, "created-dir", "a.ts"), dir: false })).toBeNull();
    writeFileSync(join(host.work, "created-dir", "a.ts"), "export const a = 1;\n");
    const copied = await oldCall("files.copy", { from: join(host.work, "created-dir", "a.ts"), into: join(host.work, "created-dir") });
    expect(copied).toContain("a copy");
    expect(await oldCall("files.rename", { from: copied, to: join(host.work, "created-dir", "b.ts") })).toBeNull();
    expect((await oldCall("files.search", { root: host.work, query: "a.ts", limit: 10 })).some((p: string) => p.endsWith("a.ts"))).toBe(true);
    expect((await oldCall("files.search", { root: host.work, query: "a.ts" })).some((p: string) => p.endsWith("a.ts"))).toBe(true);
    expect((await oldCall("files.list", { root: host.work })).some((e: Json) => e.name === "legacy-notes.txt")).toBe(true);
    expect(Array.isArray(await oldCall("files.symbols", { root: host.work, query: "a", limit: 20 }))).toBe(true);
    const architecture = await oldCall("files.architecture", { root: host.work });
    expect(architecture.project).toBeTruthy();
    expect((await oldCall("architecture.export", { root: host.work })).path).toContain("architecture.json");
    expect((await oldCall("fs.browse", { path: host.work })).path).toBe(host.work);
    expect((await oldCall("fs.browse", { path: host.work })).entries.some((e: Json) => e.name === "legacy-notes.txt")).toBe(true);
    expect(await oldCall("files.delete", { path: join(host.work, "created-dir", "b.ts") })).toBeNull();
    expect(await oldCall("git.status", { cwd: host.work })).toMatchObject({ branch: "main" });
    expect(Array.isArray(await oldCall("git.diff", { cwd: host.work }))).toBe(true);
    expect(Array.isArray(await oldCall("git.diff", { cwd: host.work, path: "legacy-notes.txt", staged: false }))).toBe(true);
    expect((await oldCall("git.branches", { cwd: host.work })).local).toContain("main");
    const listed = await oldCall("worktrees.list", { cwd: host.work });
    expect(listed.mainCheckout).toBe(host.work);
    expect(listed.worktrees[0].folder).toBe(host.work);
    expect(await oldCall("worktrees.stored", {})).toEqual([]);
    expect(await oldCall("worktrees.inspect", { folder: host.work, mainCheckout: null })).toMatchObject({ folder: host.work, files: expect.any(Number) });

    // Settings, projects, usage, platform, skills, harness, intelligence and replicas areas.
    expect(await oldCall("settings.set", { path: "scale", value: 95 })).toBeNull();
    expect(await oldCall("settings.set", { updates: [{ path: "scale", value: 100 }, { path: "follow_up", value: "queue" }] })).toBeNull();
    expect((await oldCall("settings.get", {})).scale).toBe(100);
    expect(await oldCall("projects.add", { path: host.work })).toMatchObject({ path: host.work });
    expect(Array.isArray(await oldCall("usage.windows", { force: false }))).toBe(true);
    expect(await oldCall("platform.checks", {})).toMatchObject({ tools: expect.any(Array), editors: expect.any(Array) });
    expect(Array.isArray(await oldCall("platform.editors", {}))).toBe(true);
    expect(Array.isArray(await oldCall("skills.list", { projectId: undefined }))).toBe(true);
    expect(await oldCall("harness.doctor", {})).toBeTruthy();
    expect(await oldCall("harness.config", { harness: "claude" })).toMatchObject({ harness: "claude", enabled: true });
    expect(await oldCall("intelligence.session", { id: created.id })).toEqual({ advisor: null });
    expect(await oldCall("intelligence.advisor", { id: created.id, model: null })).toBe(true);
    const inventory = await oldCall("replicas.list", { known: {} });
    expect(inventory.rows.some((row: Json) => row.id === created.id)).toBe(true);
    const hash = createHash("sha256").update("legacy block").digest("hex");
    expect(await oldCall("replicas.missing", { blocks: [hash] })).toEqual([hash]);
    expect(await oldCall("replicas.upload", { hash, data: "legacy block" })).toBeNull();
    expect(await oldCall("replicas.missing", { blocks: [hash] })).toEqual([]);
    expect(await oldCall("replicas.apply", { rows: [], changes: [] })).toEqual({ stale: [], unlinked: [] });

    // Terminal open/input/resize/close with the old api's params (ConPTY's cursor query is answered like xterm does).
    const opened = await oldCall("terminal.open", { cwd: host.work, cols: 80, rows: 24 });
    if (process.platform === "win32") {
      await eventually("the cursor query", () => browser.events.some((e: Json) => e.type === "terminal" && e.id === opened.id && e.data?.includes("\u001b[6n")));
      await oldCall("terminal.input", { id: opened.id, data: "\u001b[1;1R" });
    }
    await oldCall("terminal.resize", { id: opened.id, cols: 100, rows: 30 });
    await oldCall("terminal.input", { id: opened.id, data: process.platform === "win32" ? "exit\r" : "exit\n" });
    await browser.event("the shell's exit", (e: Json) => e.type === "terminalExit" && e.id === opened.id, browser.mark());
    expect(await oldCall("terminal.close", { id: opened.id })).toBeNull();

    expect((await oldCall("threads.get", { id: created.id })).summary.title).toBe("Renamed by old client");
    await browser.close();
    await owner.close();
  }, 180_000);

  test("the old browser's same-origin cookie authenticates the socket and HTTP routes", async () => {
    const host = await InteropHost.start("new", { name: "cookie-host" });
    const owner = await host.connect();
    const { code } = await owner.call("devices.pair");
    const response = await fetch(`${host.http}/pair`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code, name: "Safari on macOS" }),
    });
    const token = ((await response.json()) as { token: string }).token;
    const attachment = await fetch(`${host.http}/attachments`, {
      method: "POST",
      headers: { "content-type": "text/plain", "x-file-name": "a.txt", Cookie: `m4code_token=${token}` },
      body: "cookie bytes",
    });
    expect(attachment.status).toBe(200);
    const id = ((await attachment.json()) as { id: string }).id;
    expect(await fetch(`${host.http}/attachments/${id}`, { headers: { Cookie: `m4code_token=${token}` } }).then((r) => r.text())).toBe("cookie bytes");
    // A socket with only the cookie, from the host's own origin, as a same-origin browser page does.
    expect((await upgrade(host.address, "/ws?protocol=2", { Cookie: `m4code_token=${token}`, Origin: host.http })).status).toBe(101);
    await owner.close();
  }, 60_000);
});
