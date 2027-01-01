import { Effect } from "effect";
import { expect, test } from "vite-plus/test";

import { refuse } from "../base/errors.ts";
import type { Client } from "../server/client.ts";
import {
  NonceGuard,
  createMeshProxy,
  intersectScopes,
  isProxyAllowed,
  peerKeyOf,
  proofForToken,
  proofPayload,
  proxyOriginFor,
  singleHopViolation,
  sortedScopes,
  verifyScopeProof,
  type MeshProxy,
  type ScopeProofFields,
} from "./proxy.ts";

const TOKEN = "peer-token-for-b";
const NOW = 1_700_000_000_000;

const fields = (over: Partial<ScopeProofFields> = {}): ScopeProofFields => ({
  sourceHostId: "host-a",
  clientDeviceId: "device-1",
  clientId: "phone-1",
  method: "threads.create",
  scopes: ["write", "read"],
  exp: NOW + 60_000,
  nonce: "nonce-1",
  ...over,
});

const verify = (proof: unknown, over: Partial<Parameters<typeof verifyScopeProof>[2]> = {}) =>
  verifyScopeProof(peerKeyOf(TOKEN), proof, {
    now: NOW,
    nonces: new NonceGuard(),
    peerScopes: ["read", "write", "terminal", "orchestrate"],
    method: "threads.create",
    ...over,
  });

test("the proof payload pins host, client, method, command, sorted scopes, expiry and nonce", () => {
  expect(proofPayload(fields({ commandId: "cmd-9" }))).toBe(
    "host-a|device-1|phone-1|threads.create|cmd-9|read,write|1700000060000|nonce-1",
  );
  expect(peerKeyOf(TOKEN)).toMatch(/^[0-9a-f]{64}$/);
  expect(proofForToken(TOKEN, fields())).toEqual({
    ...fields({ scopes: ["read", "write"] }),
    mac: expect.stringMatching(/^[0-9a-f]{64}$/),
  });
  expect(proxyOriginFor("host-a", "device-1", "phone-1")).toBe("proxy:host-a:device-1");
  expect(proxyOriginFor("host-a", "", "phone-1")).toBe("proxy:host-a:phone-1");
  expect(proxyOriginFor("host-a", "", "")).toBe("proxy:host-a:local");
});

test("a signed proof verifies, and the effective scopes are the intersection", () => {
  const proof = proofForToken(TOKEN, fields());
  expect(verify(proof)).toMatchObject({ ok: true, scopes: ["read", "write"] });
  expect(intersectScopes(["write", "session", "read"], ["read", "terminal"])).toEqual(["read"]);
  expect(sortedScopes(["write", "read", "write"])).toEqual(["read", "write"]);
  // The peer device on B holding less narrows what the proof can grant.
  expect(verify(proofForToken(TOKEN, fields({ nonce: "n2" })), { peerScopes: ["read"] })).toMatchObject({
    ok: true,
    scopes: ["read"],
  });
});

test("tampering, a wrong method, expiry and far-future proofs all fail verification", () => {
  const proof = proofForToken(TOKEN, fields());
  expect(verify({ ...proof, scopes: ["orchestrate"] })).toMatchObject({ ok: false, error: { code: "unauthorized" } });
  expect(verify({ ...proof, method: "threads.delete" })).toMatchObject({ ok: false, error: { code: "unauthorized" } });
  expect(verify(proof, { method: "threads.delete" })).toMatchObject({ ok: false, error: { code: "unauthorized" } });
  expect(verify(proofForToken(TOKEN, fields({ exp: NOW - 1 })))).toMatchObject({ ok: false, error: { code: "unauthorized" } });
  expect(verify(proofForToken(TOKEN, fields({ exp: NOW + 120_001 })))).toMatchObject({
    ok: false,
    error: { code: "unauthorized" },
  });
  // Exactly at the window's edge still stands.
  expect(verify(proofForToken(TOKEN, fields({ exp: NOW + 120_000 })))).toMatchObject({ ok: true });
  expect(verify(null)).toMatchObject({ ok: false, error: { code: "unauthorized" } });
  expect(verify({ ...proof, mac: "short" })).toMatchObject({ ok: false, error: { code: "unauthorized" } });
});

test("a nonce cannot be replayed, and expires with its proof", () => {
  const nonces = new NonceGuard();
  const proof = proofForToken(TOKEN, fields());
  const at = (now: number) => ({ now, nonces, peerScopes: ["read", "write"], method: "threads.create" });
  expect(verifyScopeProof(peerKeyOf(TOKEN), proof, at(NOW))).toMatchObject({ ok: true });
  expect(verifyScopeProof(peerKeyOf(TOKEN), proof, at(NOW))).toMatchObject({ ok: false, error: { code: "unauthorized" } });
  // A forged proof does not burn the nonce it carries.
  const forged = { ...proofForToken(TOKEN, fields({ nonce: "fresh" })), mac: "0".repeat(64) };
  expect(verifyScopeProof(peerKeyOf(TOKEN), forged, at(NOW))).toMatchObject({ ok: false });
  expect(verifyScopeProof(peerKeyOf(TOKEN), proofForToken(TOKEN, fields({ nonce: "fresh" })), at(NOW))).toMatchObject({
    ok: true,
  });
  // Past the first proof's expiry its nonce may be spent again (the old proof itself is dead by then).
  expect(nonces.fresh("nonce-1", NOW + 90_000, NOW + 61_000)).toBe(true);
});

test("the allowlist covers the real session/file/git/terminal methods and refuses the rest", () => {
  for (const method of [
    "threads.get", "threads.create", "threads.delete", "threads.rename", "threads.triage", "threads.unsubscribe",
    "threads.fork", "threads.rewind", "threads.compact", "threads.interrupt", "threads.setOption", "threads.setPermission",
    "threads.setHarness", "threads.attachGithub", "threads.detachGithub", "threads.linkSession", "threads.unlinkSession",
    "threads.warm", "threads.continueFresh", "threads.regenerateTitle", "threads.resumeAtReset", "threads.setProject",
    "threads.entryAttachments", "threads.toolImage",
    "message.send", "queue.remove", "queue.sendNow", "approval.respond", "question.respond",
    "files.list", "files.read", "files.write", "files.create", "files.rename", "files.copy", "files.delete",
    "files.search", "files.symbols", "files.architecture", "fs.browse",
    "git.status", "git.diff", "git.commit", "git.pull", "git.push", "git.createPr", "git.branches", "git.switch",
    "git.checkpointDiff", "git.checkpointFiles", "git.generateMessage", "git.putFile",
    "worktrees.list", "worktrees.switch", "worktrees.inspect", "worktrees.remove", "worktrees.stored", "worktrees.deleteUnlisted",
    "github.repo", "github.items", "github.detail", "github.choices", "github.change", "github.createIssue", "github.checkout",
    "lsp.start", "lsp.send", "lsp.stop",
    "terminal.open", "terminal.attach", "terminal.detach", "terminal.list", "terminal.input", "terminal.resize", "terminal.close",
    "architecture.derive", "architecture.rename", "architecture.assign", "architecture.export",
  ])
    expect(isProxyAllowed(method), method).toBe(true);
  for (const method of [
    "devices.list", "devices.pair", "devices.revoke", "peers.list", "peers.link", "peers.invite", "peers.unlink",
    "peers.setAccess", "peers.sync", "settings.get", "settings.set", "projects.add", "projects.update",
    "update.status", "update.check", "harness.config", "harness.set", "platform.checks", "platform.reveal",
    "replicas.list", "replicas.apply", "push.subscribe", "push.unsubscribe", "mesh.call", "mesh.subscribe",
    "host.hello", "host.visibility", "skills.list", "skills.toggle", "insight.anything", "usage.windows",
    "intelligence.nudge", "nonsense.method",
  ])
    expect(isProxyAllowed(method), method).toBe(false);
});

test("single-hop violations are named: a hop count, a via chain, or a mesh inner method", () => {
  expect(singleHopViolation({ method: "threads.get" })).toBeNull();
  expect(singleHopViolation({ method: "mesh.call" })).toMatch(/mesh/);
  expect(singleHopViolation({ method: "threads.get", hop: 1 })).toMatch(/already crossed/);
  expect(singleHopViolation({ method: "threads.get", hop: 0 })).toBeNull();
  expect(singleHopViolation({ method: "threads.get", via: ["host-a"] })).toMatch(/already crossed/);
  expect(singleHopViolation({ method: "threads.get", via: [] })).toBeNull();
});

// ---- mesh.call on A ----------------------------------------------------------------------------------------------

const caller = (scopes: readonly string[]): Client => ({
  connection: "conn-1",
  identity: { device: "device-1", scopes },
  subscriptions: new Set(),
  appends: false,
  lazyImages: false,
  isGone: () => false,
});

interface SeenCall {
  url: string;
  init: RequestInit;
}

function aSide(over: {
  fetchImpl?: (seen: SeenCall) => Promise<Response>;
  peerFor?: (hostId: string) => { address: string; token: string } | null;
  ownAccess?: () => "full" | "controlled";
  liveIdFor?: (client: Client, target: string, explicit?: string) => string | null;
} = {}): { proxy: MeshProxy; seen: SeenCall[] } {
  const seen: SeenCall[] = [];
  const proxy = createMeshProxy({
    sourceHostId: "host-a",
    ownAccess: over.ownAccess ?? (() => "full"),
    peerFor: over.peerFor ?? (() => ({ address: "http://127.0.0.1:9999", token: TOKEN })),
    ...(over.liveIdFor === undefined ? {} : { liveIdFor: over.liveIdFor }),
    randomNonce: () => "nonce-a",
    fetchImpl: (async (url: unknown, init?: RequestInit) => {
      const call = { url: String(url), init: init ?? {} };
      seen.push(call);
      return over.fetchImpl !== undefined
        ? over.fetchImpl(call)
        : new Response(JSON.stringify({ ok: true, result: { id: "t1" } }), { status: 200 });
    }) as typeof fetch,
  });
  return { proxy, seen };
}

const run = async (effect: Effect.Effect<unknown, { code: string; message: string }>) => {
  const either = await Effect.runPromise(Effect.result(effect));
  return either._tag === "Success" ? { ok: true as const, value: either.success } : { ok: false as const, error: either.failure };
};

test("mesh.call forwards with the bearer token, a verifiable proof and the inner commandId", async () => {
  const { proxy, seen } = aSide();
  const result = await run(
    proxy.call(caller(["read", "write"]), {
      targetHostId: "host-b",
      method: "message.send",
      params: { threadId: "t1", text: "hi", commandId: "cmd-1" },
      timeoutMs: 999_999,
    }),
  );
  expect(result).toEqual({ ok: true, value: { id: "t1" } });
  expect(seen).toHaveLength(1);
  const { url, init } = seen[0]!;
  expect(url).toBe("http://127.0.0.1:9999/peer-proxy");
  expect(init.method).toBe("POST");
  expect(init.redirect).toBe("error");
  expect(init.headers).toMatchObject({ Authorization: `Bearer ${TOKEN}` });
  const body = JSON.parse(init.body as string) as Record<string, unknown>;
  expect(body).toMatchObject({
    protocolVersion: 2,
    hostId: "host-a",
    method: "message.send",
    commandId: "cmd-1",
    timeoutMs: 125_000,
  });
  const check = verifyScopeProof(peerKeyOf(TOKEN), body["proof"], {
    now: Date.now(),
    nonces: new NonceGuard(),
    peerScopes: ["read", "write"],
    method: "message.send",
  });
  expect(check).toMatchObject({ ok: true, proof: { commandId: "cmd-1", sourceHostId: "host-a" } });
});

test("mesh.call refuses forbidden and mesh inner methods, wrong caller scopes, and untrusted targets before any fetch", async () => {
  const attempts: [string, () => Promise<unknown>][] = [];
  const { proxy, seen } = aSide();
  for (const method of ["devices.list", "settings.set", "peers.invite", "mesh.call", "mesh.subscribe", "host.hello", "replicas.list"]) {
    attempts.push([
      method,
      () =>
        run(proxy.call(caller(["read", "write", "terminal", "orchestrate"]), { targetHostId: "host-b", method, params: {} })),
    ]);
  }
  attempts.push([
    "caller lacks the inner scope",
    () => run(proxy.call(caller(["read"]), { targetHostId: "host-b", method: "threads.create", params: {} })),
  ]);
  attempts.push([
    "caller lacks the terminal scope",
    () => run(proxy.call(caller(["read", "write"]), { targetHostId: "host-b", method: "terminal.open", params: {} })),
  ]);
  attempts.push([
    "a hop already taken",
    () =>
      run(
        proxy.call(caller(["read", "write"]), { targetHostId: "host-b", method: "threads.get", params: {}, hop: 1 }),
      ),
  ]);
  for (const [name, attempt] of attempts) {
    expect(await attempt(), name).toMatchObject({ ok: false, error: { code: "forbidden" } });
  }
  expect(seen).toEqual([]);

  const uncontrolled = aSide({ peerFor: () => null });
  expect(
    await run(uncontrolled.proxy.call(caller(["read", "write"]), { targetHostId: "host-c", method: "threads.get", params: {} })),
  ).toMatchObject({ ok: false, error: { code: "forbidden" } });
  const controlledSelf = aSide({ ownAccess: () => "controlled" });
  expect(
    await run(controlledSelf.proxy.call(caller(["read", "write"]), { targetHostId: "host-b", method: "threads.get", params: {} })),
  ).toMatchObject({ ok: false, error: { code: "forbidden" } });
  expect(uncontrolled.seen).toEqual([]);
  expect(controlledSelf.seen).toEqual([]);
});

test("mesh.call preserves B's refusal code and message, and binds live calls to the caller's subscription", async () => {
  const refusing = aSide({
    fetchImpl: async () =>
      new Response(JSON.stringify({ ok: false, error: { code: "conflict", message: "busy over there" } }), { status: 200 }),
  });
  expect(
    await run(refusing.proxy.call(caller(["write"]), { targetHostId: "host-b", method: "threads.create", params: {} })),
  ).toMatchObject({ ok: false, error: { code: "conflict", message: "busy over there" } });

  const live = aSide({ liveIdFor: (_client, _target, explicit) => (explicit === "foreign" ? null : "live-7") });
  const sentBody = (at: number): Record<string, unknown> => JSON.parse(live.seen[at]!.init.body as string) as Record<string, unknown>;
  await run(live.proxy.call(caller(["terminal"]), { targetHostId: "host-b", method: "terminal.open", params: { cwd: "/tmp" } }));
  expect(sentBody(0)).toMatchObject({ liveId: "live-7", method: "terminal.open" });
  // A plain call does not ride the live client.
  await run(live.proxy.call(caller(["write"]), { targetHostId: "host-b", method: "threads.create", params: {} }));
  expect(sentBody(1)).not.toHaveProperty("liveId");
  // An explicit liveId that is not the caller's own subscription is not forwarded.
  await run(
    live.proxy.call(caller(["terminal"]), { targetHostId: "host-b", method: "terminal.open", params: { cwd: "/tmp" }, liveId: "foreign" }),
  );
  expect(sentBody(2)).not.toHaveProperty("liveId");
});

test("mesh.call reports a 502/503/504 empty proxy answer as unreachable rather than a protocol error", async () => {
  for (const status of [502, 503, 504]) {
    const down = aSide({ fetchImpl: async () => new Response("", { status }) });
    expect(
      await run(down.proxy.call(caller(["read"]), { targetHostId: "host-b", method: "threads.get", params: {} })),
    ).toMatchObject({ ok: false, error: { code: "failed", message: `Could not reach that host (HTTP ${status} from its proxy).` } });
  }
  const garbled = aSide({ fetchImpl: async () => new Response("<html>not json</html>", { status: 200 }) });
  expect(
    await run(garbled.proxy.call(caller(["read"]), { targetHostId: "host-b", method: "threads.get", params: {} })),
  ).toMatchObject({ ok: false, error: { code: "failed", message: "That host answered, but not in a form this host understands." } });
});

// ---- POST /peer-proxy on B ----------------------------------------------------------------------------------------

function bSide(
  over: {
    ownAccess?: () => "full" | "controlled";
    isTrustedFull?: (hostId: string) => boolean;
    dispatch?: (client: Client, method: string, params: unknown) => Effect.Effect<unknown, never>;
    liveClientFor?: (liveId: string, source: string, scopes: readonly string[]) => Client | null;
  } = {},
): { proxy: MeshProxy; dispatched: { client: Client; method: string; params: unknown }[]; released: string[] } {
  const dispatched: { client: Client; method: string; params: unknown }[] = [];
  const released: string[] = [];
  const proxy = createMeshProxy({
    sourceHostId: "host-b",
    now: () => NOW + 1_000,
    ownAccess: over.ownAccess ?? (() => "full"),
    peerFor: () => null,
    peerSender: (caller) => (caller.device === "peer-device" ? "host-a" : null),
    isTrustedFull: over.isTrustedFull ?? (() => true),
    ...(over.liveClientFor === undefined ? {} : { liveClientFor: over.liveClientFor }),
    releaseClient: (connection) => released.push(connection),
    nonces: new NonceGuard(),
    dispatch: () => (client, method, params) => {
      dispatched.push({ client, method, params });
      return over.dispatch !== undefined
        ? over.dispatch(client, method, params)
        : Effect.succeed({ ran: method });
    },
  });
  return { proxy, dispatched, released };
}

let nonceAt = 0;
const bBody = (over: Partial<ScopeProofFields> & { liveId?: string; hop?: number; via?: string[] } = {}) => {
  const { liveId, hop, via, ...proofFields } = over;
  const proof = proofForToken(TOKEN, fields({ nonce: `b-nonce-${nonceAt++}`, ...proofFields }));
  return {
    protocolVersion: 2,
    hostId: "host-a",
    method: proof.method,
    params: { threadId: "t1" },
    proof,
    ...(liveId === undefined ? {} : { liveId }),
    ...(hop === undefined ? {} : { hop }),
    ...(via === undefined ? {} : { via }),
  };
};

const served = async (proxy: MeshProxy, body: unknown, caller: { device: string | null; scopes: string[] } = { device: "peer-device", scopes: ["read", "write", "terminal", "orchestrate"] }) =>
  Effect.runPromise(proxy.serve(caller, peerKeyOf(TOKEN), body));

test("B dispatches under a virtual client with intersected scopes and the proxy origin", async () => {
  const { proxy, dispatched, released } = bSide();
  const answer = await served(proxy, bBody());
  expect(answer).toEqual({ status: 200, body: { ok: true, result: { ran: "threads.create" } } });
  expect(dispatched).toHaveLength(1);
  expect(dispatched[0]!.client.identity).toEqual({ device: "peer-device", scopes: ["read", "write"] });
  expect(dispatched[0]!.client.proxyOrigin).toBe("proxy:host-a:device-1");
  expect(dispatched[0]!.client.connection).toBe("proxy-client:proxy:host-a:device-1");
  // A one-off virtual client is tidied up once answered, and the next call from that client reuses its name.
  expect(released).toEqual(["proxy-client:proxy:host-a:device-1"]);
  await served(proxy, bBody());
  expect(dispatched[1]!.client.connection).toBe(dispatched[0]!.client.connection);
});

test("B refuses forbidden methods, single-hop attempts, bad proofs, replays and scope escalation", async () => {
  const { proxy, dispatched } = bSide();
  const bad: [string, unknown][] = [
    ["devices.list", bBody({ method: "devices.list" })],
    ["mesh.call inner", bBody({ method: "mesh.call" })],
    ["a hop taken", bBody({ hop: 1 })],
    ["a via chain", bBody({ via: ["host-a"] })],
    ["forged proof", { ...bBody(), proof: { ...bBody().proof, mac: "f".repeat(64) } }],
  ];
  for (const [name, body] of bad) {
    const answer = await served(proxy, body);
    expect([name, answer.body], name).toEqual([name, expect.objectContaining({ ok: false })]);
  }
  // Replay: the same signed body a second time.
  const once = bBody();
  expect((await served(proxy, once)).body).toMatchObject({ ok: true });
  expect(await served(proxy, once)).toMatchObject({ body: { ok: false, error: { code: "unauthorized" } } });
  // Escalation: the proof grants write, but A's device here holds only read.
  const escalated = await served(proxy, bBody(), { device: "peer-device", scopes: ["read"] });
  expect(escalated).toMatchObject({ body: { ok: false, error: { code: "forbidden" } } });
  expect(dispatched).toHaveLength(1);
});

test("B refuses a Controlled sender, a Controlled self, and preserves dispatch refusals", async () => {
  const controlledSender = bSide({ isTrustedFull: () => false });
  expect(await served(controlledSender.proxy, bBody())).toMatchObject({ body: { ok: false, error: { code: "forbidden" } } });
  const controlledSelf = bSide({ ownAccess: () => "controlled" });
  expect(await served(controlledSelf.proxy, bBody())).toMatchObject({ body: { ok: false, error: { code: "forbidden" } } });

  const refusing = bSide({
    dispatch: () => Effect.fail(refuse("not_found", "No such thread.")) as unknown as Effect.Effect<unknown, never>,
  });
  expect(await served(refusing.proxy, bBody())).toEqual({
    status: 200,
    body: { ok: false, error: { code: "not_found", message: "No such thread." } },
  });
});

test("B refuses one-off terminal.open, terminal.attach and lsp.start: they need a live subscription", async () => {
  const { proxy, dispatched, released } = bSide();
  for (const method of ["terminal.open", "terminal.attach", "lsp.start"]) {
    const answer = await served(
      proxy,
      bBody({ method, scopes: ["read", "write", "terminal"] }),
      { device: "peer-device", scopes: ["read", "write", "terminal", "orchestrate"] },
    );
    expect(answer, method).toEqual({
      status: 200,
      body: { ok: false, error: { code: "bad_request", message: `${method} requires an active live mesh subscription.` } },
    });
  }
  // An explicit liveId B does not hold is still one-off: the phantom virtual client must never be created.
  const ghost = await served(
    proxy,
    bBody({ method: "terminal.open", scopes: ["read", "write", "terminal"], liveId: "live-ghost" }),
    { device: "peer-device", scopes: ["read", "write", "terminal", "orchestrate"] },
  );
  expect(ghost).toMatchObject({ body: { ok: false, error: { code: "bad_request" } } });
  expect(dispatched).toEqual([]);
  expect(released).toEqual([]);
  // Ordinary one-off calls are unaffected.
  expect((await served(proxy, bBody())).body).toMatchObject({ ok: true });

  // The same methods bound to a held live subscription go through on the live client.
  const live: Client = {
    connection: "mesh-live:live-1",
    identity: { device: "peer-device", scopes: ["read"] },
    subscriptions: new Set(["t1"]),
    appends: false,
    lazyImages: false,
    isGone: () => false,
    proxyOrigin: "proxy:host-a:device-1",
  };
  const bound = bSide({ liveClientFor: (liveId, source) => (liveId === "live-1" && source === "host-a" ? live : null) });
  for (const method of ["terminal.open", "lsp.start"]) {
    const answer = await served(
      bound.proxy,
      bBody({ method, scopes: ["read", "write", "terminal"], liveId: "live-1" }),
      { device: "peer-device", scopes: ["read", "write", "terminal", "orchestrate"] },
    );
    expect(answer.body, method).toMatchObject({ ok: true });
  }
  expect(bound.dispatched.map((call) => call.client.connection)).toEqual(["mesh-live:live-1", "mesh-live:live-1"]);
  expect(bound.released).toEqual([]);
});

test("B binds a live call to the live virtual client, and only for its own source host", async () => {
  const liveClient: Client = {
    connection: "mesh-live:live-1",
    identity: { device: "peer-device", scopes: ["read"] },
    subscriptions: new Set(["t1"]),
    appends: false,
    lazyImages: false,
    isGone: () => false,
    proxyOrigin: "proxy:host-a:device-1",
  };
  const { proxy, dispatched } = bSide({
    liveClientFor: (liveId, source, scopes) =>
      liveId === "live-1" && source === "host-a" ? { ...liveClient, identity: { device: "peer-device", scopes } } : null,
  });
  const answer = await served(
    proxy,
    bBody({ method: "terminal.open", scopes: ["read", "write", "terminal"], liveId: "live-1" }),
    { device: "peer-device", scopes: ["read", "write", "terminal", "orchestrate"] },
  );
  expect(answer.body).toMatchObject({ ok: true });
  expect(dispatched[0]!.client.connection).toBe("mesh-live:live-1");
  expect(dispatched[0]!.client.identity.scopes).toEqual(["read", "terminal", "write"]);
  expect(dispatched[0]!.client.subscriptions).toBe(liveClient.subscriptions);
});
