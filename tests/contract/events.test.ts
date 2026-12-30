// What the host pushes: event order and shape, `append`, notices, slow clients, reconnects and `commandId` retries.

import { createConnection, type Socket } from "node:net";
import { randomBytes } from "node:crypto";
import { writeFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, test } from "vite-plus/test";

import { refuses, type Client, type Json } from "./lib/client.ts";
import { pictureAgent, seen } from "./lib/agents.ts";
import { eventually, git, Host, outsideDir, stopProcess } from "./lib/host.ts";

let host: Host;
let client: Client;
beforeAll(async () => {
  host = await Host.start();
  client = await host.connect();
});

const uuid = () => crypto.randomUUID();
const welcome = async () => (await host.connect()).welcome;

describe("events", () => {
  test("row events carry a rising seq, above what the welcome says", async () => {
    const other = await host.connect();
    await client.chat(host.work);
    await other.until("some rows", () => other.events.filter((e) => e.type === "thread").length > 1);
    const seqs = other.events.filter((e) => e.seq !== undefined).map((e) => e.seq);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    expect(new Set(seqs).size).toBe(seqs.length);
    expect(seqs[0]).toBeGreaterThan(other.welcome.seq);
  });

  test("rows reach every socket, conversations only those that asked for them", async () => {
    const other = await host.connect();
    const thread = await client.chat(host.work);
    await other.until("the row", () => other.status(thread.id) === "idle");
    expect(other.events.filter((e) => ["entry", "append", "state", "truncate"].includes(e.type))).toEqual([]);
  });

  test("an entry event names its thread and index", async () => {
    const thread = await client.chat(host.work);
    const event = client.events.find((e) => e.type === "entry" && e.threadId === thread.id && e.entry.User === "hello");
    expect(event).toMatchObject({ type: "entry", threadId: thread.id, index: 0, entry: { User: "hello" } });
  });

  test("settings.set publishes the settings", async () => {
    const mark = client.mark();
    await client.call("settings.set", { path: "scale", value: 110 });
    const event = await client.event("settings", (e) => e.type === "settings", mark);
    expect(event.settings.scale).toBe(110);
  });

  test("harnesses publishes the list when what it is built from changes", async () => {
    const mark = client.mark();
    await client.call("settings.set", { path: "enabled_harnesses", value: ["claude", "codex"] });
    try {
      const event = await client.event("harnesses", (e) => e.type === "harnesses" && !e.harnesses.find((h: Json) => h.harness === "vibe").enabled, mark);
      expect(event.harnesses.filter((h: Json) => h.enabled).map((h: Json) => h.harness)).toEqual(["claude", "codex"]);
    } finally {
      await client.call("settings.set", { path: "enabled_harnesses", value: null });
    }
  });

  test("filesChanged names what moved under a project, but not what git ignores", async () => {
    const fresh = await Host.start();
    writeFileSync(join(fresh.work, ".gitignore"), "ignored.txt\n");
    const first = await fresh.connect();
    await first.call("projects.add", { path: fresh.work });
    await fresh.kill();
    // Watched from the start, so no wait for the watcher to notice a new project.
    await fresh.boot();
    const c = await fresh.connect();
    let n = 0;
    const event = await eventually("a change", () => {
      writeFileSync(join(fresh.work, "ignored.txt"), String(n));
      writeFileSync(join(fresh.work, ".git", "marker"), String(n));
      writeFileSync(join(fresh.work, "seen.txt"), String(n++));
      return c.events.find((e) => e.type === "filesChanged");
    });
    expect(event.root).toBe(fresh.work);
    expect(event.paths).toContain("seen.txt");
    expect(event.paths).not.toContain("ignored.txt");
    expect(event.paths.some((p: string) => p.startsWith(".git/"))).toBe(false);
  });

  describe("notices", () => {
    async function quiet() {
      const fresh = await Host.start();
      const c = await fresh.connect();
      return { fresh, c };
    }
    const notices = (c: Client, id: string) => c.events.filter((e) => e.type === "notify" && e.threadId === id);

    test("finished, needsYou and failed", async () => {
      const { fresh, c } = await quiet();
      const thread = await c.chat(fresh.work);
      await c.until("finished", () => notices(c, thread.id).length === 1);
      expect(notices(c, thread.id)[0]).toEqual({ type: "notify", threadId: thread.id, title: "hello", body: "Finished.", kind: "finished" });
      await c.busy(thread.id);
      await c.until("needsYou", () => notices(c, thread.id).some((n) => n.kind === "needsYou"));
      await c.release(thread.id);
      await c.replied(thread.id, "wrote it");
      await c.send(thread.id, "crash now");
      await c.until("failed", () => notices(c, thread.id).some((n) => n.kind === "failed"));
    });

    test("a kind switched off is not sent", async () => {
      const { fresh, c } = await quiet();
      await c.call("settings.set", { path: "notify_finished", value: false });
      const thread = await c.chat(fresh.work);
      await c.busy(thread.id);
      await c.until("needsYou", () => notices(c, thread.id).length > 0);
      expect(notices(c, thread.id).map((n) => n.kind)).toEqual(["needsYou"]);
    });

    test("while a window is visible, notices stay with the desktop shell and no socket gets them", async () => {
      const { fresh, c } = await quiet();
      await c.call("host.visibility", { visible: true });
      const thread = await c.chat(fresh.work);
      expect(notices(c, thread.id)).toEqual([]);
      await c.call("host.visibility", { visible: false });
      await c.say(thread.id, "again");
      await c.until("a notice again", () => notices(c, thread.id).length === 1);
    });

    test("a socket that closes stops counting as visible, and the last visible one decides", async () => {
      const { fresh, c } = await quiet();
      const [window, second] = [await fresh.connect(), await fresh.connect()];
      await window.call("host.visibility", { visible: true });
      await second.call("host.visibility", { visible: true });
      await window.close();
      const first = await c.chat(fresh.work);
      expect(notices(c, first.id)).toEqual([]);
      await second.close();
      const thread = await c.chat(fresh.work);
      await c.until("finished", () => notices(c, thread.id).length === 1);
    });

    test("a subagent's news stays with its parent", async () => {
      const { fresh, c } = await quiet();
      const parent = await c.chat(fresh.work);
      const child = await c.create(fresh.work, { parentId: parent.id, prompt: "child" });
      await c.replied(child.id, "ok: child");
      await c.say(parent.id, "parent again");
      expect(notices(c, child.id)).toEqual([]);
    });
  });
});

describe("growing messages", () => {
  test("without `appends` each step carries the whole message", async () => {
    const thread = await client.chat(host.work);
    await client.say(thread.id, "use a tool", "listed");
    expect(client.events.some((e) => e.type === "append")).toBe(false);
  });

  test("with `appends` only the new text is sent, `at` counted in UTF-16 units", async () => {
    const fresh = await Host.start();
    await fresh.kill();
    await fresh.boot({ env: { M4CODE_ACP_SERVER: pictureAgent(fresh) } });
    const c = await fresh.connect({ appends: true });
    const thread = await c.create(fresh.work, { prompt: "stream" });
    const steps = [["Thought", "thé "], ["Thought", "thé 🎉 "], ["Thought", "thé 🎉 end"], ["Agent", "one "], ["Agent", "one two "], ["Agent", "one two three"]] as const;
    for (const [piece, [kind, text]] of steps.entries()) {
      await c.until(text, () => c.entries[thread.id]?.some((entry) => entry?.[kind] === text) ?? false);
      seen(fresh, piece);
    }
    await c.until("the turn to end", () => c.status(thread.id) === "idle");
    // How the stream is cut into appends depends on timing — a snapshot or a coalesced outbox can deliver a piece
    // whole — so what holds is the wire contract: replaying the events rebuilds each message exactly, every append
    // starts at the UTF-16 length of what came before it, and both growing messages went out as appends at least once.
    const rebuilt = new Map<number, string>();
    const appended = new Map<number, number>();
    for (const event of c.events) {
      if (event.threadId !== thread.id) continue;
      if (event.type === "entry") {
        const text = "Thought" in event.entry ? event.entry.Thought : "Agent" in event.entry ? event.entry.Agent : null;
        if (text !== null) rebuilt.set(event.index, text);
      } else if (event.type === "append") {
        const had = rebuilt.get(event.index) ?? "";
        expect(event.at).toBe(had.length);
        rebuilt.set(event.index, had.slice(0, event.at) + event.text);
        appended.set(event.index, (appended.get(event.index) ?? 0) + 1);
      }
    }
    expect([...rebuilt.values()]).toEqual(expect.arrayContaining(["thé 🎉 end", "one two three"]));
    expect(appended.size).toBe(2);
    expect(c.entries[thread.id]).toContainEqual({ Thought: "thé 🎉 end" });
    expect(c.entries[thread.id]).toContainEqual({ Agent: "one two three" });
    const detail = await c.call("threads.get", { id: thread.id });
    expect(detail.entries).toContainEqual({ Agent: "one two three" });
  });
});

/** A WebSocket client that can stop reading, which `WebSocket` cannot. */
function stallingClient(address: string, token: string) {
  const [hostname, port] = address.split(":");
  const socket: Socket = createConnection({ host: hostname, port: Number(port) });
  let buffer = Buffer.alloc(0);
  let upgraded = false;
  const messages: Json[] = [];
  const parts: Buffer[] = [];
  let waiting: (() => void) | undefined;
  socket.on("data", (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);
    if (!upgraded) {
      const end = buffer.indexOf("\r\n\r\n");
      if (end < 0) return;
      upgraded = true;
      buffer = buffer.subarray(end + 4);
    }
    for (;;) {
      if (buffer.length < 2) break;
      let length = buffer[1] & 0x7f;
      let at = 2;
      if (length === 126) {
        if (buffer.length < 4) break;
        length = buffer.readUInt16BE(2);
        at = 4;
      } else if (length === 127) {
        if (buffer.length < 10) break;
        length = Number(buffer.readBigUInt64BE(2));
        at = 10;
      }
      if (buffer.length < at + length) break;
      const fin = buffer[0] & 0x80;
      const opcode = buffer[0] & 0x0f;
      const payload = Buffer.from(buffer.subarray(at, at + length));
      buffer = buffer.subarray(at + length);
      // Skip WebSocket control frames (close=8, ping=9, pong=10); only parse text/continuation frames.
      if (opcode >= 0x8) continue;
      parts.push(payload);
      if (fin) messages.push(JSON.parse(Buffer.concat(parts.splice(0)).toString()));
    }
    waiting?.();
  });
  socket.write(`GET /ws?protocol=2&token=${token} HTTP/1.1\r\nHost: ${address}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${randomBytes(16).toString("base64")}\r\nSec-WebSocket-Version: 13\r\n\r\n`);
  return {
    socket,
    messages,
    send(message: Json) {
      const body = Buffer.from(JSON.stringify(message));
      const mask = randomBytes(4);
      const head = body.length < 126 ? Buffer.from([0x81, 0x80 | body.length]) : Buffer.from([0x81, 0xfe, body.length >> 8, body.length & 0xff]);
      socket.write(Buffer.concat([head, mask, Buffer.from(body.map((byte, i) => byte ^ mask[i % 4]))]));
    },
    async until(what: string, check: () => boolean) {
      const timer = setTimeout(() => socket.destroy(new Error("never saw: " + what)), 40_000);
      while (!check()) await new Promise<void>((resolve) => (waiting = resolve));
      clearTimeout(timer);
    },
  };
}

describe("a client that stops reading", () => {
  test("gets the latest of each entry when it reads again, not every step", async () => {
    const thread = await client.chat(host.work);
    const slow = stallingClient(host.address, host.token);
    slow.send({ jsonrpc: "2.0", id: 1, method: "threads.get", params: { id: thread.id } });
    await slow.until("the thread", () => slow.messages.some((m) => m.id === 1));
    slow.socket.pause();
    // 400 steps of a command's output, each making the tool's entry longer.
    await client.send(thread.id, "noisy");
    await client.replied(thread.id, "built");
    slow.socket.resume();
    const entries = () => slow.messages.filter((m) => m.params?.type === "entry" && m.params.entry.Tool?.id === "noisy");
    await slow.until("the last step and the reply", () => entries().some((m) => m.params.entry.Tool.status === "Done") && slow.messages.some((m) => m.params?.entry?.Agent === "built"));
    expect(entries().length).toBeLessThan(200);
    expect(JSON.stringify(entries().at(-1))).toContain("line 400 ");
    expect(client.events.filter((e) => e.type === "entry" && e.entry.Tool?.id === "noisy").length).toBeGreaterThan(entries().length);
    slow.socket.destroy();
  });
});

describe("reconnects", () => {
  test("a turn goes on while no one is connected, and is there to read after", async () => {
    const first = await host.connect();
    const thread = await first.create(host.work, { prompt: "slow and alone" });
    await first.until("ticking", () => first.text(thread.id).includes("tick 1"));
    await first.close();
    const second = await host.connect();
    await second.until("its end", () => second.status(thread.id) === "idle" || second.welcome.threads.find((t: Json) => t.id === thread.id).status === "idle");
    const detail = await second.call("threads.get", { id: thread.id });
    expect(JSON.stringify(detail.entries)).toContain("tick 20");
  });

  test("a new socket hears nothing of a conversation until it asks", async () => {
    const thread = await client.chat(host.work);
    const other = await host.connect();
    await client.say(thread.id, "before the get");
    expect(other.events.filter((e) => e.threadId === thread.id && e.type === "entry")).toEqual([]);
  });

  test("a pending request is answered from another socket", async () => {
    const thread = await client.chat(host.work);
    const request = await client.busy(thread.id);
    const other = await host.connect();
    const detail = await other.call("threads.get", { id: thread.id });
    expect(detail.state.pending.map((p: Json) => p.id)).toEqual([request.id]);
    await other.release(thread.id);
    await client.replied(thread.id, "wrote it");
  });
});

describe("commandId", () => {
  const params = () => ({ cwd: host.work, harness: "claude", attachments: [], side: false, worktree: false, commandId: uuid() });
  const count = async () => (await welcome()).threads.length;

  test("a retry returns the first result and does nothing more", async () => {
    const create = params();
    const before = await count();
    const first = await client.call("threads.create", create);
    const again = await client.call("threads.create", create);
    expect(again).toEqual(first);
    expect(await count()).toBe(before + 1);
  });

  test("two at once run once", async () => {
    const create = params();
    const before = await count();
    const [a, b] = await Promise.all([client.call("threads.create", create), client.call("threads.create", create)]);
    expect(a).toEqual(b);
    expect(await count()).toBe(before + 1);
  });

  test("a retried message is sent to the agent once", async () => {
    const thread = await client.chat(host.work);
    const commandId = uuid();
    const first = await client.send(thread.id, "only once please", { commandId });
    await client.replied(thread.id, "ok: only once please");
    expect(await client.send(thread.id, "only once please", { commandId })).toEqual(first);
    await client.say(thread.id, "and then");
    expect(host.sent("only once please")).toBe(1);
  });

  test("a result outlives a restart", async () => {
    const fresh = await Host.start();
    let c = await fresh.connect();
    const create = { cwd: fresh.work, attachments: [], side: false, worktree: false, commandId: uuid() };
    const first = await c.call("threads.create", create);
    await fresh.kill();
    await fresh.boot();
    c = await fresh.connect();
    expect((await c.call("threads.create", create)).id).toBe(first.id);
    expect((await fresh.connect()).welcome.threads).toHaveLength(1);
  });

  test("a call that fails lets go of the id", async () => {
    const path = join(host.work, "retry-me");
    writeFileSync(path, "");
    await client.call("projects.add", { path: host.work });
    const commandId = uuid();
    await refuses(client.call("files.create", { path, commandId }), "conflict", `${path} already exists.`);
    rmSync(path);
    await client.call("files.create", { path, commandId });
    expect(readFileSync(path, "utf8")).toBe("");
  });

  test("reusing a commandId for a different method is refused with conflict", async () => {
    const commandId = uuid();
    const created = await client.call("threads.create", { ...params(), commandId });
    await refuses(client.call("threads.rename", { id: created.id, title: "ignored", commandId }), "conflict", "That commandId was already used for a different request.");
  });

  test("reads are not deduplicated, nor is typing, and an empty id is no id", async () => {
    const thread = await client.chat(host.work);
    const commandId = uuid();
    expect((await client.call("threads.get", { id: thread.id, commandId })).summary.id).toBe(thread.id);
    await client.call("threads.rename", { id: thread.id, title: "one", commandId: "" });
    await client.call("threads.rename", { id: thread.id, title: "two", commandId: "" });
    await client.until("the second", () => client.threads[thread.id].title === "two");
    for (let i = 0; i < 2; i++) {
      await refuses(client.call("terminal.input", { id: "nope", data: "x", commandId }), "not_found", "No such terminal.");
    }
  });

  test("a deleted session takes its receipts, but not the delete's own", async () => {
    const commandId = uuid();
    const created = await client.call("threads.create", { ...params(), commandId: uuid() });
    expect(await client.call("threads.delete", { id: created.id, commandId })).toBeNull();
    expect(await client.call("threads.delete", { id: created.id, commandId })).toBeNull();
    await refuses(client.call("threads.delete", { id: created.id, commandId: uuid() }), "not_found", "No such thread.");
  });
});

describe("restart recovery", () => {
  test("a queued message of a killed turn goes out once the host is back", async () => {
    const fresh = await Host.start();
    let c = await fresh.connect();
    const thread = await c.chat(fresh.work);
    await c.busy(thread.id);
    await c.send(thread.id, "waiting across the restart");
    await c.until("queued", () => c.states[thread.id].queued.length === 1);
    await fresh.kill();
    await fresh.boot();
    c = await fresh.connect();
    await c.call("threads.get", { id: thread.id });
    await c.until("delivered", () => c.said(thread.id).includes("waiting across the restart"));
    expect(fresh.sent("waiting across the restart")).toBe(1);
    expect(fresh.sent("please approve this")).toBe(1);
  });

  test("auto-resume carries on a session that was working when the host stopped cleanly", async () => {
    const fresh = await Host.start();
    let c = await fresh.connect();
    await c.call("settings.set", { path: "auto_resume_on_startup", value: true });
    const thread = await c.chat(fresh.work);
    await c.send(thread.id, "slow work");
    await c.until("working", () => c.status(thread.id) === "working" && fresh.sent("slow work") > 0);
    await stopProcess(fresh.proc!, "SIGTERM");
    await fresh.boot();
    c = await fresh.connect();
    await c.until("resumed", () => fresh.sent("Continue where you left off.") > 0, 30_000);
    expect(fresh.sent("slow work")).toBe(1);
  });

  test("a pending request is gone after a restart, and its turn is marked interrupted", async () => {
    const fresh = await Host.start();
    let c = await fresh.connect();
    const thread = await c.chat(fresh.work);
    await c.busy(thread.id);
    await fresh.kill();
    await fresh.boot();
    c = await fresh.connect();
    const detail = await c.call("threads.get", { id: thread.id });
    expect(detail.state.pending).toEqual([]);
    expect(detail.summary).toMatchObject({ status: "stopped", statusReason: "The host stopped during the last turn. Send a message to continue." });
  });

  test("titles, stamps, projects and settings survive", async () => {
    const fresh = await Host.start();
    const c = await fresh.connect();
    const thread = await c.chat(fresh.work);
    await c.call("threads.rename", { id: thread.id, title: "kept" });
    await c.call("threads.triage", { id: thread.id, action: "pin" });
    await c.call("settings.set", { path: "scale", value: 125 });
    const project = await c.call("projects.add", { path: outsideDir() });
    const environment = (await fresh.connect()).welcome.host.environmentId;
    await fresh.kill();
    await fresh.boot();
    const after = (await fresh.connect()).welcome;
    expect(after.host.environmentId).toBe(environment);
    expect(after.threads.find((t: Json) => t.id === thread.id)).toMatchObject({ title: "kept", pinnedAt: expect.any(Number) });
    expect(after.projects.map((p: Json) => p.id)).toContain(project.id);
    expect(after.settings.scale).toBe(125);
  });

  test("the store keeps a checkpoint after a restart", async () => {
    const fresh = await Host.start();
    let c = await fresh.connect();
    const thread = await c.chat(fresh.work);
    await fresh.kill();
    await fresh.boot();
    c = await fresh.connect();
    const detail = await c.call("threads.get", { id: thread.id });
    expect(detail.state.checkpoints.map((k: Json) => k.ordinal)).toEqual([1]);
    expect(git(fresh.work, "for-each-ref", `refs/m4code/${thread.id}`)).not.toBe("");
  });
});
