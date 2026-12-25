// Where the TypeScript host is meant to differ from the Rust reference. Each test says what each of the two does, in
// full: `M4CODE_HOST` picks which is expected, and neither is allowed the other's answer.

import { mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vite-plus/test";

import { refuses, type Client, type Json } from "./lib/client.ts";
import { gatedAgent, pictureAgent } from "./lib/agents.ts";
import { HOST, type HostKind } from "./lib/env.ts";
import { eventually, git, Host } from "./lib/host.ts";
import { raw, upgrade } from "./lib/http.ts";

/** Run the expectation written for the host under test. */
const perHost = <T>(of: Record<HostKind, () => T>): T => of[HOST]();

const BUSY = "Wait for the current turn to finish before continuing in a fresh session.";

describe("a stop while the agent is still starting", () => {
  test("rust sends the message once the agent is up; node keeps it in the queue", async () => {
    const host = await Host.start();
    const gate = gatedAgent(host);
    await host.kill();
    await host.boot({ env: { M4CODE_ACP_SERVER: gate.server } });
    const client = await host.connect();
    const thread = await client.create(host.work, { prompt: "stopped at start" });
    const detail = () => client.call("threads.get", { id: thread.id });
    await eventually("the start", async () => (await detail()).summary.status === "starting");
    expect(await client.call("threads.interrupt", { id: thread.id })).toBeNull();
    await perHost({
      async rust() {
        gate.open();
        await eventually("the message, then idle", async () => host.sent("stopped at start") === 1 && (await detail()).summary.status === "idle");
        expect((await detail()).state.queued).toEqual([]);
      },
      async node() {
        // The start is given up without waiting for the agent.
        await eventually("the start given up", async () => !["starting", "working"].includes((await detail()).summary.status));
        gate.open();
        // A whole turn of another session: had the message been on its way, it would have arrived.
        await client.chat(host.work, "meanwhile");
        expect(host.sent("stopped at start")).toBe(0);
        expect((await detail()).state.queued.map((q: Json) => q.text)).toEqual(["stopped at start"]);
      },
    });
  });
});

describe("a call that breaks", () => {
  test("rust never answers it; node answers with an error", async () => {
    const host = await Host.start();
    const client = await host.connect();
    // The table `usage.windows` reads, gone from under the running host: an error nothing expects.
    host.db((db) => db.exec("DROP TABLE usage_windows"));
    let answered = false;
    const call = client.call("usage.windows");
    call.then(() => (answered = true), () => (answered = true));
    await perHost({
      async rust() {
        // Calls made after it are answered, on the same socket, and it still is not.
        for (let i = 0; i < 3; i++) await client.call("settings.get");
        await client.call("devices.list");
        expect(answered).toBe(false);
      },
      async node() {
        await refuses(call, "failed", "Something went wrong in m4code. Its log says what.");
      },
    });
    expect(await client.call("ping")).toBe("pong");
  });
});

describe("an upload over 50 MB", () => {
  const size = 50 * 1024 * 1024 + 1;
  const send = async (host: Host, auth: boolean) => {
    const headers: Record<string, string> = { "Content-Length": String(size), Connection: "close" };
    if (auth) headers.Authorization = `Bearer ${host.token}`;
    return raw(host.address, "/attachments", headers, "POST", Buffer.alloc(size));
  };

  test("rust refuses it before auth, in the framework's words; node after auth, in plain words", async () => {
    const host = await Host.start();
    const [anonymous, owner] = [await send(host, false), await send(host, true)];
    perHost({
      rust() {
        expect([anonymous.status, anonymous.body]).toEqual([413, "Failed to buffer the request body: length limit exceeded"]);
        expect([owner.status, owner.body]).toEqual([413, "Failed to buffer the request body: length limit exceeded"]);
      },
      node() {
        expect([anonymous.status, anonymous.body]).toEqual([401, "Pair this device first."]);
        expect([owner.status, owner.body]).toEqual([413, "Attachments are limited to 50 MB."]);
      },
    });
  });
});

describe("rewinding over an agent that ignores a stop", () => {
  const STUCK = "The agent did not stop, so its files were left alone. Try again in a moment.";

  test("rust gives up after 10 s and leaves the files; node waits up to 15 s, by when the session has ended it", async () => {
    const host = await Host.start();
    await host.kill();
    await host.boot({ env: { M4CODE_ACP_SERVER: pictureAgent(host) } });
    const client = await host.connect();
    const file = join(host.work, "kept.txt");
    writeFileSync(file, "before the turn\n");
    const thread = await client.create(host.work, { prompt: "hello" });
    await client.replied(thread.id, "ok: hello");
    await client.send(thread.id, "be stubborn");
    await client.until("its checkpoint, and the turn", () => client.states[thread.id]?.checkpoints?.length === 2 && client.status(thread.id) === "working");
    writeFileSync(file, "written during the turn\n");
    const started = performance.now();
    const rewind = client.call("threads.rewind", { id: thread.id, ordinal: 2, files: true });
    await perHost({
      async rust() {
        await refuses(rewind, "conflict", STUCK);
        expect(performance.now() - started).toBeGreaterThan(9_500);
        expect(performance.now() - started).toBeLessThan(14_000);
        expect(readFileSync(file, "utf8")).toBe("written during the turn\n");
        expect((await client.call("threads.get", { id: thread.id })).entries.some((e: Json) => e.User === "be stubborn")).toBe(true);
      },
      async node() {
        expect(await rewind).toBeNull();
        expect(performance.now() - started).toBeLessThan(15_500);
        expect(readFileSync(file, "utf8").replace(/\r\n/g, "\n")).toBe("before the turn\n");
        await client.until("the cut", () => !client.entries[thread.id].some((e) => e.User === "be stubborn"));
      },
    });
  });
});

describe("window origins", () => {
  test("rust accepts Tauri's origins; node accepts Electron's window origin", async () => {
    const host = await Host.start();
    const cookie = { Cookie: `m4code_token=${host.token}` };
    const ask = (origin: string) => upgrade(host.address, "/ws?protocol=2", { ...cookie, Origin: origin });
    const tauri = ["tauri://localhost", "http://tauri.localhost", "https://tauri.localhost"];
    await perHost({
      async rust() {
        for (const origin of tauri) expect((await ask(origin)).status).toBe(101);
        expect((await ask("m4code-window://app")).status).toBe(403);
      },
      async node() {
        for (const origin of tauri) expect((await ask(origin)).status).toBe(403);
        expect((await ask("m4code-window://app")).status).toBe(101);
      },
    });
  });
});

describe("continueFresh on a busy session", () => {
  const fresh = (client: Client, id: string) => client.call("threads.continueFresh", { id });

  test("both refuse while a turn is working", async () => {
    const host = await Host.start();
    const client = await host.connect();
    const thread = await client.create(host.work, { prompt: "slow going" });
    await client.until("working", () => client.text(thread.id).includes("tick 2"));
    await refuses(fresh(client, thread.id), "bad_request", BUSY);
  });

  test("while it waits on the user, rust goes on and node refuses", async () => {
    const host = await Host.start();
    const client = await host.connect();
    const thread = await client.chat(host.work);
    await client.busy(thread.id);
    await perHost({
      async rust() {
        expect((await fresh(client, thread.id)).id).not.toBe(thread.id);
      },
      async node() {
        await refuses(fresh(client, thread.id), "bad_request", BUSY);
      },
    });
  });
});

describe("an empty repository on a branch that is not the default", () => {
  test("rust gives no reason; node says there are no commits yet", async () => {
    const host = await Host.start();
    const client = await host.connect();
    const cwd = join(host.work, "unborn");
    mkdirSync(cwd);
    git(cwd, "init", "-q", "-b", "another-unborn-branch");
    const found = (await client.call("worktrees.list", { cwd })) as { cannotCreate: string | null };
    perHost({
      rust() {
        expect(found.cannotCreate).toBeNull();
      },
      node() {
        expect(found.cannotCreate).toBe("A worktree can't be made: the project has no commits yet.");
      },
    });
  });
});
