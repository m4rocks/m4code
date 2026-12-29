// Wave 4 Slice M: `mesh.call` / `mesh.subscribe` against a real second host (`peer-proxy-v1` / `peer-live-v1`).
// Host A is where the client sits; host B runs the sessions and terminals the calls reach.

import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, test } from "vite-plus/test";

import { refuses, type Client, type Json } from "./lib/client.ts";
import { eventually, Host } from "./lib/host.ts";

const windows = process.platform === "win32";

let a: Host;
let b: Host;
let onA: Client & { welcome: Json };
let onB: Client & { welcome: Json };
/** A paired device's socket on A: what a phone or browser would hold. */
let mesh: Client & { welcome: Json };
let bId: string;
let threadId: string;

const meshEvents = (client: Client): Json[] =>
  client.raw.flatMap((raw) => {
    try {
      const data = JSON.parse(raw) as Json;
      return data.method === "mesh.event" ? [data.params] : [];
    } catch {
      return [];
    }
  });

const waitMesh = (what: string, match: (params: Json) => boolean) =>
  mesh.until(what, () => meshEvents(mesh).find(match));

const entryWith = (text: string) => (params: Json) =>
  params.event?.type === "entry" && params.event.threadId === threadId && JSON.stringify(params.event.entry).includes(text);

const callB = (method: string, params: Json = {}, extra: Json = {}) =>
  mesh.call("mesh.call", { targetHostId: bId, method, params, ...extra });

beforeAll(async () => {
  a = await Host.start({ env: { M4CODE_HOST_NAME: "alpha" } });
  b = await Host.start({ env: { M4CODE_HOST_NAME: "beta" } });
  onA = await a.connect();
  onB = await b.connect();
  bId = onB.welcome.host.environmentId as string;
  const { code } = await onA.call("devices.pair");
  await onB.call("peers.link", { address: a.http, code });
  const paired = await a.pair("mesh-client");
  mesh = await a.connect({}, paired.token);
  await onB.call("projects.add", { path: b.work });
  await onB.call("settings.set", { path: "shell", value: windows ? "cmd.exe" : "/bin/sh" });
});

describe("live mesh to a linked Full host", () => {
  test("the peer summary advertises live capabilities and liveness", async () => {
    const peer = await eventually("B live on A", async () => {
      const peers = (await onA.call("peers.sync")) as Json[];
      const found = peers.find((p: Json) => p.hostId === bId);
      return found?.live === true ? found : undefined;
    });
    expect(peer).toMatchObject({ hostId: bId, linked: true, reachable: true, access: "full", live: true });
    expect(peer.liveCapabilities).toEqual(expect.arrayContaining(["peer-proxy-v1", "peer-live-v1", "terminal-reattach-v1"]));
  });

  test("threads.create and threads.get run on B through mesh.call", async () => {
    const created = await callB("threads.create", {
      cwd: b.work,
      harness: "claude",
      attachments: [],
      side: false,
      worktree: false,
      prompt: "mesh hello",
    });
    threadId = created.id as string;
    expect(threadId).toBeTruthy();
    const detail = await callB("threads.get", { id: threadId });
    expect(detail.summary).toMatchObject({ id: threadId, cwd: b.work });
    // The session really lives on B, not A.
    const onBDetail = await eventually("the turn on B", async () => {
      const got = await onB.call("threads.get", { id: threadId });
      return JSON.stringify(got.entries).includes("ok: mesh hello") ? got : undefined;
    });
    expect(onBDetail.summary.id).toBe(threadId);
  });

  test("mesh.subscribe streams B's turn as mesh.event, and a retried commandId runs once on B", async () => {
    const sub = await mesh.call("mesh.subscribe", {
      targetHostId: bId,
      subscriptionId: "main",
      threadIds: [threadId],
      workspace: true,
    });
    expect(sub).toMatchObject({ subscriptionId: "main", liveId: expect.stringMatching(/\S+/), bootId: expect.stringMatching(/\S+/), seq: expect.any(Number) });

    const commandId = randomUUID();
    const params = { threadId, text: "mesh turn one", attachments: [], steer: false, commandId };
    const first = await callB("message.send", params);
    const second = await callB("message.send", params);
    expect(second).toEqual(first);

    const seen = await waitMesh("the streamed reply", entryWith("ok: mesh turn one"));
    expect(b.sent("mesh turn one")).toBe(1);
    expect(seen).toMatchObject({ hostId: bId, subscriptionId: "main", event: { type: "entry", threadId } });
    await eventually("B idle after the turn", async () => {
      const got = await callB("threads.get", { id: threadId });
      return got.summary.status === "idle" ? got : undefined;
    });
  });

  test("approval.respond through mesh.call answers B's pending request", async () => {
    await callB("message.send", { threadId, text: "please approve this", attachments: [], steer: false });
    const asked = await waitMesh(
      "the streamed permission request",
      (params) =>
        params.event?.type === "state" &&
        params.event.threadId === threadId &&
        params.event.state.pending?.some((p: Json) => p.kind === "permission"),
    );
    const pending = asked.event.state.pending.find((p: Json) => p.kind === "permission");
    expect(await callB("approval.respond", { threadId, requestId: pending.id, optionId: "allow" })).toBeNull();
    // The fake agent answers an approval by doing the work ("wrote it"), not with an `ok:` line.
    await waitMesh("the approved reply", entryWith("wrote it"));
  });

  test("a terminal opened through mesh.call streams its output over mesh.event", async () => {
    const echo = (value: string) => (windows ? `echo ${value.slice(0, 2)}^${value.slice(2)}\r` : `echo ${value.slice(0, 2)}''${value.slice(2)}\n`);
    const terminalOutput = (id: string) =>
      meshEvents(mesh)
        .filter((params: Json) => params.event?.type === "terminal" && params.event.id === id)
        .map((params: Json) => params.event.data as string)
        .join("");

    const opened = await callB("terminal.open", { cwd: b.work, cols: 80, rows: 24 });
    const id = opened.id as string;
    expect(id).toBeTruthy();
    if (windows) {
      await mesh.until("the cursor probe", () => terminalOutput(id).includes("\u001b[6n"));
      await callB("terminal.input", { id, data: "\u001b[1;1R" });
    }
    await callB("terminal.input", { id, data: echo("mesh-terminal-marker") });
    await mesh.until("the terminal marker", () => terminalOutput(id).includes("mesh-terminal-marker"));
    expect(await callB("terminal.close", { id })).toBeNull();
  });

  test("mesh.unsubscribe stops the stream", async () => {
    expect(await mesh.call("mesh.unsubscribe", { subscriptionId: "main" })).toBeNull();
    const count = () =>
      meshEvents(mesh).filter(
        (params: Json) =>
          params.subscriptionId === "main" &&
          (params.event?.threadId === threadId || params.event?.thread?.id === threadId),
      ).length;
    const before = count();
    await callB("message.send", { threadId, text: "after unsub turn", attachments: [], steer: false });
    await eventually("the unsubscribed turn on B", async () => {
      const got = await onB.call("threads.get", { id: threadId });
      return JSON.stringify(got.entries).includes("ok: after unsub turn") && got.summary.status === "idle" ? got : undefined;
    });
    // Give any straggler a moment to (not) arrive, then the count must not have moved.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(count()).toBe(before);
  });

  test("a terminal.open or lsp.start with no live subscription is refused instead of wedging on a phantom client", async () => {
    // The subscription above is gone, so nothing binds these calls to a live virtual client on B any more.
    await refuses(
      callB("terminal.open", { cwd: b.work, cols: 80, rows: 24 }),
      "bad_request",
      /terminal\.open requires an active live mesh subscription/,
    );
    await refuses(callB("lsp.start", {}), "bad_request", /lsp\.start requires an active live mesh subscription/);
  });

  test("forbidden and mesh inner methods are refused with forbidden", async () => {
    for (const method of ["devices.list", "settings.set", "peers.invite"]) {
      await refuses(
        callB(method, method === "settings.set" ? { path: "wake_lock", value: false } : {}),
        "forbidden",
        /cannot be called through a peer proxy/,
      );
    }
    await refuses(
      mesh.call("mesh.call", { targetHostId: bId, method: "mesh.call", params: { targetHostId: bId, method: "threads.get" } }),
      "forbidden",
      /mesh methods cannot be proxied/,
    );
  });

  test("scope escalation is refused on A before anything crosses", async () => {
    const narrow = await a.pair("mesh-narrow", ["read"]);
    const narrowClient = await a.connect({}, narrow.token);
    await refuses(
      narrowClient.call("mesh.call", { targetHostId: bId, method: "threads.create", params: {} }),
      "forbidden",
      "This device may not threads.create (needs the write scope).",
    );
    await refuses(
      narrowClient.call("mesh.call", { targetHostId: bId, method: "terminal.open", params: {} }),
      "forbidden",
      "This device may not terminal.open (needs the terminal scope).",
    );
    await narrowClient.close();
  });

  test("a Controlled peer takes neither proxy calls nor subscriptions", async () => {
    await onA.call("peers.setAccess", { hostId: bId, access: "controlled" });
    await refuses(callB("threads.get", { id: threadId }), "forbidden", /trusted Full/);
    await refuses(
      mesh.call("mesh.subscribe", { targetHostId: bId, subscriptionId: "late", threadIds: [threadId] }),
      "forbidden",
      /trusted Full/,
    );
  });
});
