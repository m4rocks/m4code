import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect, Exit, Scope } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { WebSocket } from "ws";

import type { Entry } from "@/protocol/Entry";
import type { Event } from "@/protocol/Event";
import type { HostDescriptor } from "@/protocol/HostDescriptor";
import type { PendingRequest } from "@/protocol/PendingRequest";
import type { QueuedMessage } from "@/protocol/QueuedMessage";
import type { ThreadState } from "@/protocol/ThreadState";
import type { ThreadStatus } from "@/protocol/ThreadStatus";
import type { ThreadSummary } from "@/protocol/ThreadSummary";

import { failure, refuse } from "../base/errors.ts";
import { OneShot } from "../base/one-shot.ts";
import { Attachments } from "../core/attachments.ts";
import { EventBus } from "../core/events.ts";
import { Db } from "../store/db.ts";
import { devicesEpoch } from "../store/devices.ts";
import { ALL_SCOPES, Auth, CONTROLLED_NEEDS_PEER, hashToken, MAX_OPEN_CODES, type NewDevice } from "./auth.ts";
import type { Client, Dispatch } from "./client.ts";
import { connect } from "../pair.ts";
import { identify, isSafeBind, type Paired, type PeerLiveSocket, serve, type ServerNeeds, WINDOW_ORIGIN, windowOrigins } from "./http.ts";
import { Outbox, OUTBOX_LIMIT, SentText } from "./outbox.ts";
import { ClientSocket, laneOf, MAX_MISSED_PINGS, PING_MS, REVALIDATE_MS, type SocketNeeds } from "./socket.ts";
import { locateIn, readStatus } from "./tailscale.ts";

let folder: string;
let db: Db;
let scope: Scope.Closeable;
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "m4code-server-"));
  mkdirSync(join(folder, "blobs"));
  db = Db.open(join(folder, "state.sqlite"));
  scope = Effect.runSync(Scope.make());
});
afterEach(async () => {
  await Effect.runPromise(Scope.close(scope, Exit.void));
  db.close();
  rmSync(folder, { recursive: true, force: true });
});

const entry = (threadId: string, index: number, words: string): Event => ({ type: "entry", threadId, index, entry: { Agent: words } });

describe("pairing", () => {
  const paired = (result: ReturnType<Auth["redeem"]>): NewDevice => {
    if (!("token" in result) || result.token === "" || result.deviceId === null) throw new Error("not paired");
    return { deviceId: result.deviceId, token: result.token };
  };
  const other = (...codes: string[]) => {
    for (let n = 0; ; n++) if (!codes.includes(String(n).padStart(6, "0"))) return String(n).padStart(6, "0");
  };

  it("the window's token has every scope", () => {
    const auth = new Auth(db);
    expect(auth.check(auth.bootstrap)).toEqual({ device: null, scopes: ALL_SCOPES });
    expect(auth.check("nope")).toBeNull();
    expect(auth.check("")).toBeNull();
  });

  it("a code pairs once, and wrong codes run out", () => {
    const auth = new Auth(db);
    const first = auth.openPairing().code;
    for (const left of [4, 3, 2, 1]) expect(auth.redeem(other(first), "phone", null)).toMatchObject({ message: `Wrong code. ${left} attempts left.` });
    expect(auth.redeem(other(first), "phone", null)).toMatchObject({ message: "Wrong code. Open pairing on the host again." });
    expect(auth.redeem(first, "phone", null)).toMatchObject({ message: expect.stringContaining("Pairing is not open") });
    const { code } = auth.openPairing();
    const { token, deviceId } = paired(auth.redeem(` ${code} `, "  ", null));
    expect(auth.check(token)).toEqual({ device: deviceId, scopes: ["read", "write", "terminal", "orchestrate"] });
    expect(db.devices()[0]?.name).toBe("Unnamed device");
    expect(auth.redeem(code, "again", null)).toHaveProperty("message");
    db.revokeDevice(deviceId);
    expect(auth.check(token)).toBeNull();
  });

  it("a code expires after five minutes", () => {
    let now = 1_000;
    const auth = new Auth(db, () => now);
    const { code, expiresAt } = auth.openPairing();
    expect(expiresAt).toBe(301_000);
    now = 300_999;
    expect(auth.pairingOpen).toBe(true);
    now = 301_000;
    expect(auth.pairingOpen).toBe(false);
    expect(auth.redeem(code, "phone", null)).toMatchObject({ message: expect.stringContaining("expired") });
  });

  it("a second code leaves the first open and shares its attempts", () => {
    const auth = new Auth(db);
    const [first, second] = [auth.openPairing().code, auth.openPairing().code];
    expect(auth.redeem(other(first, second), "phone", null)).toMatchObject({ message: "Wrong code. 4 attempts left." });
    paired(auth.redeem(second, "peer", null));
    paired(auth.redeem(first, "phone", null));
    expect(auth.pairingOpen).toBe(false);
  });

  it("pairing again with the old token revokes the old device", () => {
    const auth = new Auth(db);
    const pair = (replaces: string | null) => paired(auth.redeem(auth.openPairing().code, "phone", replaces)).token;
    const old = pair(null);
    const next = pair(old);
    expect([auth.check(old), auth.check(next) === null, db.devices().length]).toEqual([null, false, 1]);
    // The window's token names no device, so passing it revokes nothing.
    pair(auth.bootstrap);
    expect(db.devices()).toHaveLength(2);
  });

  it("invites never take the place of a code on screen, and codes stay few", () => {
    const auth = new Auth(db);
    const { code } = auth.openPairing();
    for (let n = 0; n < 8; n++) auth.openInvite(null);
    paired(auth.redeem(code, "phone", null));
    const crowded = new Auth(db);
    const codes = Array.from({ length: MAX_OPEN_CODES }, () => crowded.openPairing().code);
    expect(crowded.openInvite(null)).toBeNull();
    expect(() => crowded.openPairing()).toThrow(/Too many pairing codes are already open/);
    paired(crowded.redeem(codes[0]!, "phone", null));
    paired(crowded.redeem(codes.at(-1)!, "phone", null));
  });

  it("answers the access and whether a code was manual, and remembers a manual device once", () => {
    const auth = new Auth(db);
    const manual = paired(auth.redeem(auth.openPairing().code, "phone", null));
    expect(auth.redeem(auth.openPairing("controlled").code, "laptop", null)).toEqual({
      deviceId: null,
      token: "",
      access: "controlled",
      manual: true,
    });
    const invited = paired(auth.redeem(auth.openInvite(null)!.code, "desk", null));
    expect(auth.takeManual(manual.deviceId)).toBe(true);
    expect(auth.takeManual(manual.deviceId)).toBe(false);
    expect(auth.takeManual(invited.deviceId)).toBe(false);
    expect(db.devices()).toHaveLength(2);
  });

  it("closeCodes drops every open code", () => {
    const auth = new Auth(db);
    const codes = [auth.openPairing().code, auth.openPairing("controlled").code, auth.openInvite(null)!.code];
    auth.closeCodes();
    expect(auth.pairingOpen).toBe(false);
    for (const code of codes)
      expect(auth.redeem(code, "phone", null)).toMatchObject({ message: expect.stringContaining("Pairing is not open") });
    paired(auth.redeem(auth.openPairing().code, "phone", null));
  });

  it("a controlled code without a peer stays open and creates no device", () => {
    const auth = new Auth(db);
    const old = paired(auth.redeem(auth.openPairing().code, "phone", null));
    const { code } = auth.openPairing("controlled");
    expect(auth.redeem(code, "laptop", old.token, { peer: false })).toMatchObject({ message: CONTROLLED_NEEDS_PEER });
    expect(auth.pairingOpen).toBe(true);
    expect(auth.check(old.token)).not.toBeNull();
    expect(auth.redeem(code, "laptop", old.token, { peer: true })).toMatchObject({ deviceId: null, token: "", access: "controlled" });
    expect(auth.pairingOpen).toBe(false);
    expect(auth.check(old.token)).not.toBeNull();
    expect(db.devices()).toHaveLength(1);
    // A full code is still one-use.
    const full = auth.openPairing().code;
    paired(auth.redeem(full, "laptop", null));
    expect(auth.redeem(full, "laptop", null)).toHaveProperty("message");
  });
});

describe("what waits for a socket", () => {
  const cut = (len: number): Event => ({ type: "truncate", threadId: "t", len });
  const state = (turnStartedAt: number | null, rest: Partial<ThreadState> = {}): Event => ({
    type: "state",
    threadId: "t",
    state: { turnStartedAt, pending: [], queued: [], ...rest } as unknown as ThreadState,
  });
  const row = (seq: number, status: ThreadStatus): Event => ({ type: "thread", seq, thread: { id: "t", status, statusReason: null } as ThreadSummary });
  const words = (outbox: Outbox): string[] => {
    const out: string[] = [];
    for (let next = outbox.next(); next !== null; next = outbox.next()) {
      if (next.kind !== "event") out.push(next.kind === "resync" ? "resync" : next.kind === "mesh" ? next.method : next.reply);
      else {
        const { event } = next;
        if (event.type === "entry") out.push(`${event.threadId}${event.index}=${"Agent" in event.entry ? event.entry.Agent : "?"}`);
        else if (event.type === "truncate") out.push(`cut ${event.len}`);
        else if (event.type === "state") out.push(`turn ${event.state.turnStartedAt}`);
        else if (event.type === "thread") out.push(`row ${event.seq} ${event.thread.status}`);
        else if (event.type === "terminal") out.push(event.data);
        else out.push(event.type);
      }
    }
    return out;
  };
  const holding = (...events: Event[]) => {
    const outbox = new Outbox();
    for (const event of events) outbox.event(event, true);
    return outbox;
  };

  it("a newer copy takes the place of the one waiting", () => {
    expect(words(holding(entry("t", 0, "a"), entry("t", 1, "b"), entry("u", 0, "x"), entry("t", 0, "a2"), entry("t", 1, "b2")))).toEqual(["t0=a2", "t1=b2", "u0=x"]);
  });

  it("terminal output all goes out", () => {
    const piece = (data: string): Event => ({ type: "terminal", id: "1", data });
    expect(words(holding(piece("a"), piece("b"), piece("b")))).toEqual(["a", "b", "b"]);
  });

  it("an entry keeps how it came", () => {
    const outbox = holding({ ...entry("t", 0, "a"), origin: { kind: "steer" } } as Event, entry("t", 0, "a2"));
    expect(outbox.next()).toMatchObject({ event: { origin: { kind: "steer" }, entry: { Agent: "a2" } } });
  });

  it("a cut drops the rows it takes and stays ahead of the new ones", () => {
    expect(words(holding(entry("t", 0, "a"), entry("t", 1, "old"), entry("t", 2, "old"), cut(1), entry("t", 0, "a2"), entry("t", 1, "new")))).toEqual([
      "t0=a", "cut 1", "t0=a2", "t1=new",
    ]);
  });

  it("a turn ends after its last words", () => {
    expect(words(holding(state(1), row(1, "working"), state(1), row(2, "working"), entry("t", 0, "last words"), state(null), row(3, "idle")))).toEqual([
      "turn 1", "row 2 working", "t0=last words", "turn null", "row 3 idle",
    ]);
  });

  it("a question comes after the words before it, and a message is shown before it leaves the queue", () => {
    const asked = [{ id: "p" }] as unknown as PendingRequest[];
    expect(words(holding(state(1), entry("t", 0, "may I?"), state(1, { pending: asked })))).toEqual(["turn 1", "t0=may I?", "turn 1"]);
    const queued = [{ id: "q" }] as unknown as QueuedMessage[];
    expect(words(holding(state(1, { queued }), entry("t", 0, "go"), state(1)))).toEqual(["turn 1", "t0=go", "turn 1"]);
  });

  it("a session removed and added again stays", () => {
    expect(words(holding(row(1, "idle"), { type: "threadRemoved", seq: 0, id: "t" }, row(2, "idle")))).toEqual(["row 1 idle", "threadRemoved", "row 2 idle"]);
  });

  it("coalesces repeated replicasChanged notices into one", () => {
    expect(words(holding({ type: "replicasChanged" }, { type: "replicasChanged" }, { type: "replicasChanged" }))).toEqual(["replicasChanged"]);
  });

  it("a snapshot keeps its place", () => {
    const outbox = holding(entry("t", 0, "a"));
    outbox.snapshot("snapshot");
    outbox.event(entry("t", 0, "a2"), true);
    expect(words(outbox)).toEqual(["t0=a", "snapshot", "t0=a2"]);
  });

  it("leaving a conversation drops what waits for it but not its row", () => {
    const outbox = holding(entry("t", 0, "a"), cut(0), state(null), row(1, "idle"), entry("u", 0, "x"));
    outbox.forget("t");
    expect(words(outbox)).toEqual(["row 1 idle", "u0=x"]);
  });

  it("past the limit the rest is a resync", () => {
    const outbox = holding(...Array.from({ length: OUTBOX_LIMIT + 5 }, (_, index) => entry("t", index, "")));
    const all = words(outbox);
    expect([all.length, all.at(-1)]).toEqual([OUTBOX_LIMIT + 1, "resync"]);
    outbox.event(entry("t", 0, "after"), true);
    expect(words(outbox)).toEqual(["t0=after"]);
    // Only snapshots past the limit: nothing can be evicted, so they are refused (and overflow signalled) instead
    // of being kept, and no resync is owed for a queue that held only answers.
    for (let n = 0; n < OUTBOX_LIMIT + 5; n++) outbox.snapshot("s");
    expect(words(outbox)).toEqual(Array.from({ length: OUTBOX_LIMIT }, () => "s"));
  });

  it("a snapshot at the limit evicts the oldest event instead of being dropped, and a resync is owed", () => {
    const outbox = new Outbox();
    const evicted: string[] = [];
    for (let n = 0; n < OUTBOX_LIMIT; n++) outbox.event(entry("t", n, `w${n}`), true, n === 0 ? () => void evicted.push("oldest") : undefined);
    expect(outbox.snapshot("answer")).toBe(true);
    expect(evicted).toEqual(["oldest"]);
    const all = words(outbox);
    expect(all).toHaveLength(OUTBOX_LIMIT + 1);
    expect(all[0]).toBe("t1=w1");
    expect(all.at(-2)).toBe("answer");
    expect(all.at(-1)).toBe("resync");
    expect(all).not.toContain("t0=w0");
  });

  it("a snapshot with only snapshots waiting overflows instead of growing the queue", () => {
    let overflows = 0;
    const outbox = new Outbox(() => overflows++);
    for (let n = 0; n < OUTBOX_LIMIT; n++) expect(outbox.snapshot("s")).toBe(true);
    expect(outbox.snapshot("one too many")).toBe(false);
    expect(outbox.snapshot("and another")).toBe(false);
    expect(overflows).toBe(2);
    expect(words(outbox)).toEqual(Array.from({ length: OUTBOX_LIMIT }, () => "s"));
  });

  it("coalesced and dropped events always invoke every sent callback exactly once", () => {
    const calls: string[] = [];
    const outbox = new Outbox();
    outbox.event(entry("t", 0, "a"), true, () => void calls.push("first"));
    outbox.event(entry("t", 0, "a2"), true, () => void calls.push("second"));
    outbox.event(entry("t", 0, "a3"), true, () => void calls.push("third"));
    const waiting = outbox.next();
    if (waiting?.kind !== "event") throw new Error("expected a wrapped event");
    waiting.sent?.();
    expect(calls).toEqual(["first", "second", "third"]);
    // Dropped by a truncate and by leaving the conversation: the sender still hears from every one.
    const dropped: string[] = [];
    const brief = new Outbox();
    brief.event(entry("t", 0, "kept"), true, () => void dropped.push("kept"));
    brief.event(entry("t", 1, "cut"), true, () => void dropped.push("cut"));
    brief.event(entry("u", 0, "left"), true, () => void dropped.push("left"));
    brief.event(cut(1), true, () => void dropped.push("truncate itself"));
    expect(dropped).toEqual(["cut"]);
    brief.forget("u");
    expect(dropped).toEqual(["cut", "left"]);
    // A coalesced-away copy whose replacement is then dropped: both callbacks fire, once each.
    brief.event(entry("t", 0, "again"), true, () => void dropped.push("again-1"));
    brief.event(entry("t", 0, "again2"), true, () => void dropped.push("again-2"));
    brief.forget("t");
    expect(dropped).toEqual(["cut", "left", "kept", "truncate itself", "again-1", "again-2"]);
  });

  it("a late entry update does not coalesce back across a state change for the same session", () => {
    // The state barrier: the second entry stays behind the state that came after the first entry, rather than
    // replacing the first entry ahead of it.
    expect(words(holding(state(1), entry("t", 0, "a"), state(null), entry("t", 0, "a2")))).toEqual(["turn 1", "t0=a", "turn null", "t0=a2"]);
    // And the other way round: a state update does not coalesce back across the entry in between.
    const sameState = state(1);
    expect(words(holding(sameState, entry("t", 0, "a"), state(1)))).toEqual(["turn 1", "t0=a", "turn 1"]);
    // A different session's state is no barrier.
    const other: Event = { type: "state", threadId: "u", state: { turnStartedAt: 2, pending: [], queued: [] } as unknown as ThreadState };
    expect(words(holding(entry("t", 0, "a"), other, entry("t", 0, "a2")))).toEqual(["t0=a2", "turn 2"]);
  });

  it("state coalescing compares the whole ThreadState, not only the turn, pending and queued", () => {
    const base = { mode: "a", plan: [] };
    // Identical states coalesce into one.
    expect(words(holding(state(1, base), state(1, base)))).toEqual(["turn 1"]);
    // Differing only outside the old three fields still stays behind, as its own news.
    expect(words(holding(state(1, base), state(1, { mode: "b", plan: [] })))).toEqual(["turn 1", "turn 1"]);
    expect(words(holding(state(1), state(1, { turns: [{ startedAt: 5 }] } as Partial<ThreadState>)))).toEqual(["turn 1", "turn 1"]);
  });

  it("state coalescing skips the full stringify when the fast fields already differ", () => {
    let stringified = 0;
    const counted = (turnStartedAt: number, marker: string): Event =>
      ({
        type: "state",
        threadId: "t",
        state: {
          turnStartedAt,
          pending: [],
          queued: [],
          turns: [],
          mode: null,
          bomb: {
            toJSON: () => {
              stringified++;
              return { marker };
            },
          },
        },
      }) as unknown as Event;
    // The turn differs: the states cannot be equal, and neither is ever stringified.
    expect(words(holding(counted(1, "same"), counted(2, "same")))).toEqual(["turn 1", "turn 2"]);
    expect(stringified).toBe(0);
    // The fast fields tie (same turn, lengths and mode): the full comparison still runs and still separates them.
    expect(words(holding(counted(1, "a"), counted(1, "b")))).toEqual(["turn 1", "turn 1"]);
    expect(stringified).toBeGreaterThan(0);
  });

  it("a dropped mesh event owes its subscription a mesh.resync once the queue empties", () => {
    const outbox = new Outbox();
    for (let n = 0; n < OUTBOX_LIMIT; n++) outbox.event(entry("t", n, `w${n}`), true);
    const params = (subscriptionId: string) => ({ hostId: "host-b", subscriptionId, event: { type: "entry" } });
    expect(outbox.mesh("mesh.event", params("s1"))).toBe(false);
    // A repeat drop for the same subscription collapses into the one resync it is owed.
    expect(outbox.mesh("mesh.event", params("s1"))).toBe(false);
    expect(outbox.mesh("mesh.event", params("s2"))).toBe(false);
    const drained: unknown[] = [];
    for (let next = outbox.next(); next !== null; next = outbox.next()) drained.push(next);
    expect(drained).toHaveLength(OUTBOX_LIMIT + 3);
    expect(drained[OUTBOX_LIMIT]).toEqual({ kind: "resync" });
    expect(drained.slice(OUTBOX_LIMIT + 1)).toEqual([
      { kind: "mesh", method: "mesh.resync", params: { hostId: "host-b", subscriptionId: "s1" } },
      { kind: "mesh", method: "mesh.resync", params: { hostId: "host-b", subscriptionId: "s2" } },
    ]);
    expect(outbox.isEmpty).toBe(true);
    expect(outbox.next()).toBeNull();
    // A mesh drop whose params name no subscription owes no mesh resync.
    const bare = new Outbox();
    for (let n = 0; n < OUTBOX_LIMIT; n++) bare.event(entry("t", n, `w${n}`), true);
    expect(bare.mesh("mesh.event", { nope: true })).toBe(false);
    const bareWords = words(bare);
    expect(bareWords.at(-1)).toBe("resync");
    expect(bareWords).toHaveLength(OUTBOX_LIMIT + 1);
  });

  it("a growing message goes out as what was added, and anything else whole", () => {
    const sent = new SentText();
    expect(sent.append(entry("t", 3, "Hé 👋"))).toBeNull();
    sent.remember(entry("t", 3, "Hé 👋"));
    // Counted in UTF-16, where the emoji is two.
    expect(sent.append(entry("t", 3, "Hé 👋 there"))).toEqual({ type: "append", threadId: "t", index: 3, at: 5, text: " there" });
    // Not remembered: that one was dropped on the way, so the next still builds on what the client has.
    expect(sent.append(entry("t", 3, "Hé 👋 there you"))).toMatchObject({ at: 5, text: " there you" });
    const thought: Entry = { Thought: "Hé 👋 there" };
    for (const whole of [
      entry("t", 3, "Rewritten"),
      entry("t", 4, "Hé 👋 there"),
      { type: "entry", threadId: "t", index: 3, entry: thought } as Event,
      entry("other", 3, "Hé 👋 there"),
      { ...entry("t", 3, "Hé 👋 there"), origin: { kind: "steer" } } as Event,
    ]) expect(sent.append(whole)).toBeNull();
    sent.remember(cut(3));
    expect(sent.append(entry("t", 3, "Hé 👋 there"))).toBeNull();
  });
});

interface Made {
  readonly http: string;
  readonly auth: Auth;
  readonly events: EventBus;
  readonly paired: Paired[];
  readonly calls: string[];
  readonly closed: string[];
  readonly clients: Client[];
  readonly pairDevice: (name?: string) => NewDevice;
  readonly open: (token?: string) => Promise<Talk>;
}

/** A client that keeps what it hears until the test reads it. */
class Talk {
  readonly socket: WebSocket;
  readonly heard: Record<string, unknown>[] = [];
  code: number | null = null;
  constructor(socket: WebSocket) {
    this.socket = socket;
    socket.on("message", (data) => void this.heard.push(JSON.parse((data as Buffer).toString()) as Record<string, unknown>));
    socket.on("close", (code) => {
      this.code = code;
    });
    socket.on("error", () => undefined);
  }
  say(id: number, method: string, params: object = {}): void {
    this.socket.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
  }
  async answer(id: number): Promise<Record<string, unknown>> {
    await expect.poll(() => this.heard.some((message) => message["id"] === id)).toBe(true);
    return this.heard.find((message) => message["id"] === id)!;
  }
}

async function host(dispatch: Dispatch = () => Effect.succeed("ok"), rest: Partial<ServerNeeds> = {}): Promise<Made> {
  const auth = new Auth(db);
  const events = new EventBus();
  const [paired, calls, closed, clients]: [Paired[], string[], string[], Client[]] = [[], [], [], []];
  const descriptor: HostDescriptor = {
    environmentId: "env", hostName: "desk", address: null, protocolVersion: 2, version: "1", capabilities: [], pairingOpen: false, machine: "desktop",
  };
  const needs: ServerNeeds = {
    db,
    auth,
    events,
    attachments: new Attachments(db, folder),
    dispatch: (client, method, params) => {
      calls.push(method);
      if (!clients.includes(client)) clients.push(client);
      return dispatch(client, method, params);
    },
    fork: (effect) => void Effect.runFork(effect),
    descriptor: () => descriptor,
    connected: (_connection, deviceId) => void calls.push(`connected ${deviceId}`),
    disconnected: (connection) => Effect.sync(() => void closed.push(connection)),
    stampOf: () => null,
    revocations: devicesEpoch,
    paired: (pairing) =>
      Effect.sync(() => {
        paired.push(pairing);
        return null;
      }),
    peer: (path, caller, body) => Effect.succeed({ status: 200, body: { path, device: caller.device, body } }),
    image: (path) => (path.includes("secret") ? Effect.fail(refuse("forbidden", "That path is outside what this host can open.")) : Effect.succeed(path)),
    endForUpdate: null,
    remoteAccess: () => true,
    ...rest,
  };
  const bound = await Effect.runPromise(Scope.provide(serve(needs, { ip: "127.0.0.1", port: 0 }, false), scope));
  const http = `http://127.0.0.1:${bound.port}`;
  return {
    http, auth, events, paired, calls, closed, clients,
    pairDevice: (name = "phone") => auth.mintDevice(name),
    open: async (token = auth.bootstrap) => {
      const talk = new Talk(new WebSocket(`${http.replace("http", "ws")}/ws?protocol=2&token=${token}`));
      await new Promise((resolve, reject) => talk.socket.once("open", resolve).once("error", reject));
      return talk;
    },
  };
}

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

describe("who may call", () => {
  it("a token works from any page, and a cookie only from the host's own or the window's", () => {
    const auth = new Auth(db);
    const { token, deviceId } = auth.mintDevice("web");
    const from = (headers: Record<string, string>, query: string | null = null) => {
      try {
        return identify(auth, { headers: { host: "100.64.0.5:8734", ...headers } }, query).identity.device;
      } catch (error) {
        return (error as { status: number }).status;
      }
    };
    const cookie = `other=1; m4code_token=${token}`;
    expect(from({ origin: "https://app.m4code.dev", authorization: `Bearer ${token}` })).toBe(deviceId);
    expect(from({}, token)).toBe(deviceId);
    expect(from({ cookie })).toBe(deviceId);
    expect(from({ origin: "http://100.64.0.5:8734", cookie })).toBe(deviceId);
    expect(from({ origin: "m4code-window://app", cookie })).toBe(deviceId);
    expect(from({ origin: "tauri://localhost", cookie })).toBe(403);
    expect(from({ origin: "http://tauri.localhost", cookie })).toBe(403);
    expect(from({ origin: "https://tauri.localhost", cookie })).toBe(403);
    expect(from({ origin: "https://evil.example", cookie })).toBe(403);
    expect(from({ origin: "null", cookie })).toBe(403);
    expect(from({})).toBe(401);
    expect(from({ authorization: "Bearer wrong", cookie })).toBe(401);
  });

  it("only loopback and tailnet addresses are listened to unasked", async () => {
    for (const ip of ["127.0.0.1", "::1", "100.100.1.2", "fd7a:115c:a1e0::1"]) expect([ip, isSafeBind(ip)]).toEqual([ip, true]);
    for (const ip of ["0.0.0.0", "::", "192.168.1.2", "100.200.1.2", "100.63.0.1", "10.0.0.1"]) expect([ip, isSafeBind(ip)]).toEqual([ip, false]);
    const refused = await Effect.runPromise(Effect.flip(Effect.scoped(serve({} as ServerNeeds, { ip: "0.0.0.0", port: 1 }, false))));
    expect(refused.message).toMatch(/^Refusing to listen on 0\.0\.0\.0:1: only loopback/);
  });

  it("a preflight from a public page may reach the tailnet", async () => {
    const { http } = await host();
    const headers = { Origin: "https://m4code.vercel.app", "Access-Control-Request-Method": "POST", "Access-Control-Request-Private-Network": "true" };
    const answer = await fetch(`${http}/pair`, { method: "OPTIONS", headers });
    expect(answer.status).toBe(200);
    expect(answer.headers.get("access-control-allow-private-network")).toBe("true");
    expect(answer.headers.get("access-control-allow-origin")).toBe("https://m4code.vercel.app");
    expect(answer.headers.get("access-control-allow-headers")).toContain("x-file-name");
  });

  it("with remote access off, what a proxy passes on is refused, sockets too", async () => {
    const { http, auth } = await host(undefined, { remoteAccess: () => false });
    const url = `${http}/.well-known/m4code/host`;
    expect((await fetch(url)).status).toBe(200);
    expect((await fetch(url, { headers: { "X-Forwarded-For": "100.64.0.2" } })).status).toBe(403);
    const socket = new WebSocket(`${http.replace("http", "ws")}/ws?protocol=2&token=${auth.bootstrap}`, { headers: { "X-Forwarded-For": "100.64.0.2" } });
    const status = await new Promise((resolve) => socket.on("error", () => undefined).once("unexpected-response", (_request, answer) => resolve(answer.statusCode)));
    expect(status).toBe(403);
  });

  it("unknown paths and wrong methods say so", async () => {
    const { http } = await host();
    expect((await fetch(`${http}/nope`)).status).toBe(404);
    expect((await fetch(`${http}/pair`)).status).toBe(405);
    expect((await fetch(`${http}/ws?protocol=1`)).status).toBe(426);
  });

  it("cookie auth allows dev server origins only in dev builds, and upgrade errors use standard HTTP status lines", async () => {
    const { http, auth } = await host();
    const release = windowOrigins(false);
    const dev = windowOrigins(true);
    expect(release.has(WINDOW_ORIGIN)).toBe(true);
    expect(release.has("http://localhost:1420")).toBe(false);
    expect(release.has("http://127.0.0.1:1420")).toBe(false);
    expect(dev.has("http://localhost:1420")).toBe(true);
    expect(() =>
      identify(auth, { headers: { origin: "http://localhost:1420", host: "127.0.0.1:8734", cookie: `m4code_token=${auth.bootstrap}` } }, null, release),
    ).toThrow("That origin may not connect to this host.");
    expect(
      identify(auth, { headers: { origin: "http://localhost:1420", host: "127.0.0.1:8734", cookie: `m4code_token=${auth.bootstrap}` } }, null, dev).token,
    ).toBe(auth.bootstrap);

    const socket = new WebSocket(`${http.replace("http", "ws")}/ws?protocol=1&token=${auth.bootstrap}`);
    const seen = await new Promise<{ status: number | undefined; message: string | undefined }>((resolve) =>
      socket.on("error", () => undefined).once("unexpected-response", (_request, answer) => resolve({ status: answer.statusCode, message: answer.statusMessage })),
    );
    expect(seen).toEqual({ status: 426, message: "Upgrade Required" });
  });
});

describe("pairing over HTTP", () => {
  const pair = (http: string, body: object, headers: Record<string, string> = {}) =>
    fetch(`${http}/pair`, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });

  it("gives a token and a cookie, and replaces the device the cookie named", async () => {
    const { http, auth, paired } = await host();
    const first = await pair(http, { code: auth.openPairing().code, name: "phone" });
    const { token, hostName, access } = (await first.json()) as { token: string; hostName: string; access: string };
    expect(hostName).toBe("desk");
    expect(access).toBe("full");
    expect(first.headers.get("set-cookie")).toBe(`m4code_token=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000`);
    const old = auth.check(token)?.device;
    await pair(http, { code: auth.openPairing().code, name: "phone" }, { Cookie: `m4code_token=${token}` });
    expect(paired).toMatchObject([{ replaced: null, peer: null, host: null, access: "full", manual: true }, { replaced: old }]);
    expect(auth.check(token)).toBeNull();
    expect(db.devices()).toHaveLength(1);
  });

  it("a controlled code used by a plain client gives no token and stays open", async () => {
    const { http, auth, paired } = await host();
    const { code } = auth.openPairing("controlled");
    const answer = await pair(http, { code, name: "phone" });
    expect([answer.status, await answer.json(), answer.headers.get("set-cookie")]).toEqual([403, { error: CONTROLLED_NEEDS_PEER }, null]);
    expect(db.devices()).toEqual([]);
    expect(paired).toEqual([]);
    expect(auth.pairingOpen).toBe(true);
    const computer = { environmentId: "laptop-env", hostName: "Laptop" };
    const second = await pair(http, { code, name: "laptop", host: computer, peer: { address: "http://100.64.0.2:8734", token: "back" } });
    expect(second.status).toBe(200);
    expect(second.headers.get("set-cookie")).toBeNull();
    expect(await second.json()).toMatchObject({ token: "", access: "controlled", hostName: "desk", environmentId: "env" });
    expect(paired).toMatchObject([
      { deviceId: null, replaced: null, host: computer, peer: { address: "http://100.64.0.2:8734", token: "back" }, access: "controlled", manual: true },
    ]);
    expect(db.devices()).toEqual([]);
  });

  it("a refused pairing revokes the device it made, keeps the old one and sets no cookie", async () => {
    const { http, auth } = await host(undefined, { paired: () => Effect.succeed("Not this one.") });
    const old = auth.redeem(auth.openPairing().code, "phone", null);
    if (!("token" in old) || old.deviceId === null) throw new Error("not paired");
    const answer = await pair(http, { code: auth.openPairing().code, name: "phone", replaces: old.token });
    expect([answer.status, await answer.json(), answer.headers.get("set-cookie")]).toEqual([403, { error: "Not this one." }, null]);
    expect(db.devices().map((device) => device.id)).toEqual([old.deviceId]);
    expect(auth.check(old.token)).not.toBeNull();
  });

  it("a pairing answer that blows up revokes the device it just made instead of orphaning it", async () => {
    const { http, auth } = await host(undefined, { paired: () => Effect.die(new Error("boom")) });
    const old = auth.redeem(auth.openPairing().code, "phone", null);
    if (!("token" in old) || old.deviceId === null) throw new Error("not paired");
    const answer = await pair(http, { code: auth.openPairing().code, name: "phone", replaces: old.token });
    expect([answer.status, await answer.json(), answer.headers.get("set-cookie")]).toEqual([
      403,
      { error: "Something went wrong in m4code." },
      null,
    ]);
    // Only the caller's old device remains: the just-minted one was revoked with the refusal.
    expect(db.devices().map((device) => device.id)).toEqual([old.deviceId]);
    expect(auth.check(old.token)).not.toBeNull();
  });

  it("a controlled pairing that is refused keeps the caller's old device, and one that stands replaces it", async () => {
    const refused = await host(undefined, { paired: () => Effect.succeed("The backlink did not answer.") });
    const old = refused.auth.redeem(refused.auth.openPairing().code, "phone", null);
    if (!("token" in old) || old.deviceId === null) throw new Error("not paired");
    const failed = await pair(
      refused.http,
      { code: refused.auth.openPairing("controlled").code, name: "laptop", replaces: old.token, peer: { environmentId: "x" } },
    );
    expect([failed.status, await failed.json()]).toEqual([403, { error: "The backlink did not answer." }]);
    expect(refused.auth.check(old.token)).not.toBeNull();
    expect(db.devices().map((device) => device.id)).toEqual([old.deviceId]);
  });

  it("a controlled pairing that stands revokes the caller's old device", async () => {
    const { http, auth } = await host();
    const old = auth.redeem(auth.openPairing().code, "phone", null);
    if (!("token" in old) || old.deviceId === null) throw new Error("not paired");
    const answer = await pair(
      http,
      { code: auth.openPairing("controlled").code, name: "laptop", replaces: old.token, peer: { environmentId: "x" } },
    );
    expect(answer.status).toBe(200);
    expect(auth.check(old.token)).toBeNull();
    expect(db.devices()).toEqual([]);
  });

  it("says why a code is refused in `error`", async () => {
    const { http } = await host();
    const answer = await pair(http, { code: "000000", name: "phone" });
    expect([answer.status, await answer.json()]).toEqual([403, { error: expect.stringContaining("Pairing is not open") }]);
    expect((await pair(http, { name: "phone" })).status).toBe(422);
    expect((await fetch(`${http}/pair`, { method: "POST", body: "{}" })).status).toBe(415);
  });
});

describe("files over HTTP", () => {
  const upload = (http: string, token: string, body: string, name = "a%20b%2B.txt") =>
    fetch(`${http}/attachments`, { method: "POST", headers: { ...bearer(token), "Content-Type": "text/plain", "X-File-Name": name }, body });

  it("an attachment comes back as it went in, and one copy is kept of the same bytes", async () => {
    const { http, auth } = await host();
    const stored = (await (await upload(http, auth.bootstrap, "hello")).json()) as { id: string };
    expect(stored).toMatchObject({ name: "a b+.txt", mime: "text/plain", bytes: 5 });
    await upload(http, auth.bootstrap, "hello");
    expect(readdirSync(join(folder, "blobs"))).toHaveLength(1);
    const back = await fetch(`${http}/attachments/${stored.id}?token=${auth.bootstrap}`);
    expect([
      await back.text(),
      back.headers.get("x-file-name"),
      back.headers.get("content-type"),
      back.headers.get("content-security-policy"),
      back.headers.get("x-content-type-options"),
    ]).toEqual(["hello", "a+b%2B.txt", "text/plain", "sandbox", "nosniff"]);
    expect(back.headers.get("cache-control")).toContain("immutable");
    expect((await fetch(`${http}/attachments/%E0%A4%A`, { headers: bearer(auth.bootstrap) })).status).toBe(400);
    rmSync(join(folder, "blobs"), { recursive: true });
    expect((await fetch(`${http}/attachments/${stored.id}`, { headers: bearer(auth.bootstrap) })).status).toBe(410);
    expect((await fetch(`${http}/attachments/none`, { headers: bearer(auth.bootstrap) })).status).toBe(404);
  });

  it("over 50 MB is refused, also when the size is not said first, and leaves nothing", async () => {
    const { http, auth } = await host();
    const status = await new Promise<number | string>((resolve) => {
      const sending = request(`${http}/attachments`, { method: "POST", headers: bearer(auth.bootstrap) }, (answer) => resolve(answer.statusCode ?? 0));
      sending.on("error", (error) => resolve(error.message));
      const chunk = Buffer.alloc(1024 * 1024);
      let left = 52;
      const more = () => {
        if (left-- > 0) sending.write(chunk, more);
        else sending.end();
      };
      more();
    });
    // The host may hang up before the client is done sending.
    expect([413, "write ECONNRESET", "read ECONNRESET", "write EPIPE", "write ECONNABORTED"]).toContain(status);
    await expect.poll(() => readdirSync(join(folder, "blobs"))).toEqual([]);
  });

  it("needs a device that may write", async () => {
    const { http } = await host();
    expect((await upload(http, "wrong", "x")).status).toBe(401);
    db.addDevice("reader", "reader", hashToken("read only"), ["read"], null);
    expect((await upload(http, "read only", "x")).status).toBe(403);
    expect((await fetch(`${http}/peer-code`, { method: "POST", headers: bearer("read only") })).status).toBe(403);
    expect(readdirSync(join(folder, "blobs"))).toEqual([]);
  });

  it("an image without a path is a bad request before auth", async () => {
    const { http, auth } = await host();
    expect((await fetch(`${http}/files/image`)).status).toBe(400);
    expect((await fetch(`${http}/files/image?token=${auth.bootstrap}`)).status).toBe(400);
  });

  it("an image is sent sandboxed, and nothing else is", async () => {
    const { http, auth } = await host();
    const get = (path: string) => fetch(`${http}/files/image?path=${encodeURIComponent(path)}&token=${auth.bootstrap}`);
    writeFileSync(join(folder, "a.SVG"), "<svg/>");
    writeFileSync(join(folder, "a.txt"), "x");
    const image = await get(join(folder, "a.SVG"));
    expect([image.headers.get("content-type"), image.headers.get("content-security-policy"), image.headers.get("x-content-type-options")]).toEqual([
      "image/svg+xml",
      "sandbox",
      "nosniff",
    ]);
    expect((await get(join(folder, "a.txt"))).status).toBe(415);
    expect((await get(join(folder, "none.png"))).status).toBe(404);
    const refused = await get("/secret.png");
    expect([refused.status, await refused.text()]).toEqual([403, "That path is outside what this host can open."]);
  });
});

describe("linked hosts over HTTP", () => {
  const post = (url: string, token: string, body: object) =>
    fetch(url, { method: "POST", headers: { ...bearer(token), "Content-Type": "application/json" }, body: JSON.stringify(body) });

  it("must speak this version to sync, and are named by their own token", async () => {
    const { http, pairDevice } = await host();
    const { token, deviceId } = pairDevice();
    const old = await post(`${http}/sync/v2`, token, { fromEnvironmentId: "b" });
    expect([old.status, await old.json()]).toEqual([400, { error: "Update m4code" }]);
    expect(await (await post(`${http}/sync/v2`, token, { protocolVersion: 2 })).json()).toMatchObject({ device: deviceId });
    expect((await post(`${http}/peer-code`, token, {})).status).toBe(200);
    const refused = await post(`${http}/peer-code`, "wrong", {});
    expect([refused.status, await refused.json()]).toEqual([401, { error: "This device is not paired, or its pairing was revoked." }]);
  });

  it("hands a /peer-live socket ping, pong and terminate, and a stillPaired that follows revocation", async () => {
    let seen: { socket: PeerLiveSocket; caller: { device: string | null }; tokenHash: string; stillPaired: () => boolean } | null =
      null;
    const { http, pairDevice } = await host(undefined, {
      peerLive: (socket, caller, tokenHash, stillPaired) => {
        seen = { socket, caller, tokenHash, stillPaired };
      },
    });
    const { token, deviceId } = pairDevice("peer");
    const client = new WebSocket(`${http.replace("http", "ws")}/peer-live?protocol=2`, { headers: bearer(token) });
    client.on("error", () => undefined);
    await new Promise<void>((resolve, reject) => client.once("open", () => resolve()).once("error", reject));
    await expect.poll(() => seen).not.toBeNull();
    const captured = seen!;
    expect(captured.caller.device).toBe(deviceId);
    expect(captured.tokenHash).toBe(hashToken(token));
    expect(typeof captured.socket.ping).toBe("function");
    expect(typeof captured.socket.onPong).toBe("function");
    expect(typeof captured.socket.terminate).toBe("function");
    expect(captured.stillPaired()).toBe(true);
    let pongs = 0;
    captured.socket.onPong!(() => pongs++);
    captured.socket.ping!();
    await expect.poll(() => pongs).toBe(1);
    db.revokeDevice(deviceId);
    expect(captured.stillPaired()).toBe(false);
    captured.socket.terminate!();
    await expect.poll(() => client.readyState).toBe(WebSocket.CLOSED);
  });

  it("give a caller revoked while they run no answer, except those that may end its own access", async () => {
    const { http, pairDevice } = await host(undefined, {
      peer: (_path, caller) =>
        Effect.sync(() => {
          db.revokeDevice(caller.device!);
          return { status: 200, body: { said: "session text" } };
        }),
    });
    const status = async (path: string) => (await post(`${http}${path}`, pairDevice().token, { protocolVersion: 2 })).status;
    for (const path of ["/peer-bridge", "/session-sync/v2", "/peer-code", "/peer-invite", "/peer-update/v2"]) expect([path, await status(path)]).toEqual([path, 401]);
    for (const path of ["/sync/v2", "/peer-unlink"]) expect([path, await status(path)]).toEqual([path, 200]);
  });
});

describe("ending the host for an update", () => {
  it("only the local desktop may, and only once nothing runs", async () => {
    let [busy, ended] = [true, 0];
    const endForUpdate = Effect.suspend(() => {
      if (busy) return failure("Finish active sessions first.");
      ended++;
      return Effect.void;
    });
    const { http, auth, pairDevice } = await host(undefined, { endForUpdate });
    const ask = async (headers: Record<string, string>) => (await fetch(`${http}/desktop-update`, { method: "POST", headers })).status;
    expect(await ask(bearer(pairDevice().token))).toBe(403);
    expect(await ask({ ...bearer(auth.bootstrap), Origin: "m4code-window://app" })).toBe(403);
    expect(await ask({ ...bearer(auth.bootstrap), Cookie: "a=b" })).toBe(403);
    expect(await ask({})).toBe(403);
    expect(await ask(bearer("wrong"))).toBe(403);
    expect(await ask(bearer(auth.bootstrap))).toBe(409);
    busy = false;
    expect([await ask(bearer(auth.bootstrap)), ended]).toEqual([204, 1]);
  });

  it("a window's own host never does", async () => {
    const { http, auth } = await host();
    expect((await fetch(`${http}/desktop-update`, { method: "POST", headers: bearer(auth.bootstrap) })).status).toBe(404);
  });
});

describe("a socket", () => {
  it("answers calls, refusals and nonsense", async () => {
    const { open } = await host((_client, method) =>
      method === "bad" ? Effect.fail(refuse("not_found", "No.")) : method === "broken" ? Effect.die(new Error("bug")) : Effect.succeed({ method }),
    );
    const talk = await open();
    talk.say(1, "ping");
    talk.say(2, "good");
    talk.say(3, "bad");
    talk.say(4, "broken");
    talk.socket.send("{");
    expect(await talk.answer(1)).toMatchObject({ result: "pong" });
    expect(await talk.answer(2)).toMatchObject({ result: { method: "good" } });
    expect(await talk.answer(3)).toMatchObject({ error: { code: -32004, message: "No.", data: { code: "not_found" } } });
    expect(await talk.answer(4)).toMatchObject({ error: { code: -32000 } });
    await expect.poll(() => talk.heard.some((message) => message["id"] === null)).toBe(true);
  });

  it("a slow call holds up no other, but one of the same lane waits", async () => {
    const slow = new OneShot<true>();
    const order: string[] = [];
    const { open } = await host((_client, method, params) => {
      const name = `${method} ${JSON.stringify(params)}`;
      const work = method === "threads.get" ? slow.wait : Effect.void;
      return Effect.andThen(work, Effect.sync(() => void order.push(name)));
    });
    const talk = await open();
    talk.say(1, "threads.get", { id: "a" });
    talk.say(2, "threads.unsubscribe", { id: "a" });
    talk.say(3, "git.status");
    await talk.answer(3);
    expect(order).toEqual(["git.status {}"]);
    slow.send(true);
    await talk.answer(2);
    expect(order).toEqual(["git.status {}", 'threads.get {"id":"a"}', 'threads.unsubscribe {"id":"a"}']);
    expect(laneOf("message.send", { threadId: "a" })).not.toBe(laneOf("message.send", { threadId: "b" }));
    expect(laneOf("threads.create", {})).toBeNull();
  });

  it("leaving a session and coming back run in order on that session's lane, and sessions do not block each other", () => {
    expect(laneOf("threads.get", { id: "t" })).toBe("following:t");
    expect(laneOf("threads.get", { id: "t" })).toBe(laneOf("threads.unsubscribe", { id: "t" }));
    expect(laneOf("threads.get", { id: "t" })).not.toBe(laneOf("threads.get", { id: "u" }));
    expect(laneOf("threads.get", { id: "t" })).not.toBe(laneOf("host.hello", { id: "t" }));
    expect(laneOf("host.hello", {})).toBe("following:hello");
  });

  it("a get pipelined behind hello waits for it, the two threads' gets run together, and answers publish in arrival order", async () => {
    const gates = { hello: new OneShot<true>(), a: new OneShot<true>(), b: new OneShot<true>() };
    const started: string[] = [];
    const finished: string[] = [];
    const { open } = await host((client, method, params) => {
      const id = String((params as { id: string }).id);
      if (method === "host.hello") {
        started.push("hello");
        return Effect.tap(gates.hello.wait, () => Effect.sync(() => void finished.push("hello")));
      }
      if (method === "threads.get") {
        client.subscriptions.add(id);
        started.push(`get ${id}`);
        const gate = id === "a" ? gates.a : gates.b;
        return Effect.as(
          Effect.tap(gate.wait, () => Effect.sync(() => void finished.push(`get ${id}`))),
          id,
        );
      }
      return Effect.succeed("ok");
    });
    const talk = await open();
    talk.say(1, "host.hello");
    talk.say(2, "threads.get", { id: "a" });
    talk.say(3, "threads.get", { id: "b" });
    await expect.poll(() => started).toEqual(["hello"]);
    await new Promise((resolve) => setTimeout(resolve, 50));
    // Neither get has started its dispatch: both are gated behind the hello still in flight.
    expect(started).toEqual(["hello"]);
    gates.hello.send(true);
    await talk.answer(1);
    // Both threads' dispatches have now started, on their own lanes, while neither gate below is open.
    await expect.poll(() => [...started].sort()).toEqual(["get a", "get b", "hello"]);
    expect(finished).toEqual(["hello"]);
    // Let the later call finish first: its answer must wait at the FIFO gate behind the earlier thread's answer.
    gates.b.send(true);
    await expect.poll(() => finished).toEqual(["hello", "get b"]);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(talk.heard.filter((m) => m["id"] === 3)).toEqual([]);
    gates.a.send(true);
    expect(await talk.answer(2)).toMatchObject({ result: "a" });
    expect(await talk.answer(3)).toMatchObject({ result: "b" });
    expect(talk.heard.filter((m) => typeof m["id"] === "number").map((m) => m["id"])).toEqual([1, 2, 3]);
  });

  it("gets the events of the sessions it follows, its own and everyone's", async () => {
    const { open, events, clients } = await host((client, _method, params) =>
      Effect.sync(() => {
        client.subscriptions.add(String((params as { id: string }).id));
        client.lazyImages = true;
      }),
    );
    const talk = await open();
    talk.say(1, "threads.get", { id: "t" });
    await talk.answer(1);
    const heard = () => talk.heard.flatMap((message) => (message["method"] === "event" ? [message["params"] as Event] : []));
    events.publishThread(entry("other", 0, "no"), "other");
    events.publishTo({ type: "terminal", id: "1", data: "no" }, "another socket");
    events.publishNotice({ type: "threadRemoved", seq: 1, id: "no" }, true, false);
    events.publishTo({ type: "terminal", id: "1", data: "mine" }, clients[0]!.connection);
    const call = { id: "1", title: "Look", kind: null, status: "Done", content: [{ Image: { mime: "image/png", data: "AAAA" } }] };
    events.publishThread({ type: "entry", threadId: "t", index: 0, entry: { Tool: call } as unknown as Entry }, "t");
    events.publish({ type: "threadRemoved", seq: 2, id: "x" });
    await expect.poll(() => heard().length).toBe(3);
    expect(heard()).toMatchObject([{ data: "mine" }, { entry: { Tool: { content: [{ Image: { data: "" } }] } } }, { type: "threadRemoved", seq: 2 }]);
  });

  it("an event that comes while a snapshot is made follows it", async () => {
    const made = new OneShot<true>();
    const { open, events } = await host((client) => {
      client.subscriptions.add("t");
      return Effect.as(made.wait, "snapshot");
    });
    const talk = await open();
    talk.say(1, "threads.get", { id: "t" });
    await new Promise((resolve) => setTimeout(resolve, 50));
    events.publishThread(entry("t", 0, "newer"), "t");
    made.send(true);
    await expect.poll(() => talk.heard.length).toBe(2);
    expect(talk.heard).toMatchObject([{ id: 1, result: "snapshot" }, { params: { entry: { Agent: "newer" } } }]);
  });

  it("an event held behind two snapshots follows the later one, never landing between them", async () => {
    const gate = new OneShot<true>();
    const { open, events, calls } = await host((client, method, params) => {
      if (method === "threads.get") {
        client.subscriptions.add(String((params as { id: string }).id));
        return Effect.as(gate.wait, "get-snapshot");
      }
      return Effect.succeed("hello-snapshot");
    });
    const talk = await open();
    talk.say(1, "threads.get", { id: "t" });
    talk.say(2, "host.hello");
    // Both snapshots are in flight (the hello's already finished and waits at the publish gate behind the get).
    await expect.poll(() => calls.includes("threads.get") && calls.includes("host.hello")).toBe(true);
    events.publishThread(entry("t", 0, "newer"), "t");
    gate.send(true);
    await expect.poll(() => talk.heard.length).toBe(3);
    const order = talk.heard.map((message) => (message["id"] !== undefined ? message["id"] : "event"));
    expect(order).toEqual([1, 2, "event"]);
    expect(talk.heard[2]).toMatchObject({ method: "event", params: { entry: { Agent: "newer" } } });
  });

  it("a slow one skips to the latest words", async () => {
    const { open, events } = await host((client) =>
      Effect.sync(() => {
        client.subscriptions.add("t");
        client.appends = true;
      }),
    );
    const talk = await open();
    talk.say(1, "threads.get", { id: "t" });
    await talk.answer(1);
    let words = "0";
    for (let n = 0; n <= 50; n++) events.publishThread(entry("t", 0, (words += ` ${n}`)), "t");
    let shown = "";
    const read = () => {
      shown = "";
      for (const { params } of talk.heard.slice(1) as { params: Event }[]) {
        if (params.type === "entry") shown = (params.entry as { Agent: string }).Agent;
        if (params.type === "append") shown = shown.slice(0, params.at) + params.text;
      }
      return shown;
    };
    await expect.poll(read).toBe(words);
    expect(talk.heard.length - 1).toBeLessThanOrEqual(2);
  });

  it("closes at its next call once its device is revoked, and ends what it opened", async () => {
    const { open, pairDevice, calls, closed } = await host();
    const { token, deviceId } = pairDevice();
    const talk = await open(token);
    expect(calls).toEqual([`connected ${deviceId}`]);
    talk.say(1, "git.status");
    await talk.answer(1);
    db.revokeDevice(deviceId);
    talk.say(2, "files.write");
    talk.say(3, "files.write");
    await expect.poll(() => talk.code).not.toBeNull();
    expect(calls).toEqual([`connected ${deviceId}`, "git.status"]);
    await expect.poll(() => closed.length).toBe(1);
  });
});

describe("a socket with no room", () => {
  /** A socket that takes one message and then waits: the test gives it room by releasing that message's callback,
   * which is when the socket above is allowed to send the next thing waiting for it. */
  class FakeSocket {
    bufferedAmount = 0;
    pings = 0;
    terminated = false;
    #closedFired = false;
    readonly taken: string[] = [];
    readonly #callbacks: ((error?: Error) => void)[] = [];
    readonly #handlers = new Map<string, ((...args: never[]) => void)[]>();
    on(event: string, handler: (...args: never[]) => void): void {
      this.#handlers.set(event, [...(this.#handlers.get(event) ?? []), handler]);
    }
    send(words: string, callback: (error?: Error) => void): void {
      this.taken.push(words);
      this.#callbacks.push(callback);
    }
    ping(): void {
      this.pings += 1;
    }
    terminate(): void {
      this.terminated = true;
      this.close();
    }
    close(): void {
      if (this.#closedFired) return;
      this.#closedFired = true;
      for (const handler of this.#handlers.get("close") ?? []) handler();
    }
    pong(): void {
      for (const handler of this.#handlers.get("pong") ?? []) handler();
    }
    say(id: number, method: string, params: object = {}): void {
      const raw = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
      for (const handler of this.#handlers.get("message") ?? []) handler(raw as never, false as never);
    }
    release(): void {
      this.#callbacks.shift()?.();
    }
    get waiting(): boolean {
      return this.#callbacks.length > 0;
    }
  }

  const held = (results: string[], revokedDuring?: string, extra: Partial<SocketNeeds> = {}) => {
    const fake = new FakeSocket();
    const bus = new EventBus();
    const closed: string[] = [];
    const calls: string[] = [];
    let revoked = 0;
    const resultsLeft = [...results];
    const needs: SocketNeeds = {
      ...extra,
      events: bus,
      dispatch: (client, method) =>
        Effect.sync(() => {
          calls.push(method);
          if (method === revokedDuring) revoked++;
          if (method === "threads.get") client.subscriptions.add("t");
          return resultsLeft.shift() ?? "x";
        }),
      codeNumber: () => -32000,
      fork: (effect) => void Effect.runFork(effect),
      stillPaired: () => revoked === 0,
      revocations: () => revoked,
      closed: (connection) => Effect.sync(() => void closed.push(connection)),
    };
    new ClientSocket(fake as unknown as WebSocket, { device: null, scopes: [] }, needs);
    const heard = () => fake.taken.map((words) => JSON.parse(words) as Record<string, unknown>);
    return { fake, bus, closed, calls, heard, revoke: () => { revoked++; } };
  };

  it("a revoked device hears no further event, even if it says nothing itself", () => {
    const { fake, bus, revoke } = held([]);
    bus.publish({ type: "harnesses", harnesses: [] });
    expect(fake.taken).toHaveLength(1);
    fake.release();
    revoke();
    bus.publish({ type: "harnesses", harnesses: [] });
    expect(fake.taken).toHaveLength(1);
  });

  it("a call still running when its device is revoked hands nothing over", async () => {
    const { fake, calls, heard } = held(["424242"], "peers.invite");
    fake.say(1, "peers.invite", {});
    await expect.poll(() => heard()).toHaveLength(1);
    expect(calls).toEqual(["peers.invite"]);
    expect(heard()[0]).toEqual({ jsonrpc: "2.0", id: 1, result: null });
  });

  it("an owed resync goes out once the client makes room, covering what came meanwhile", async () => {
    const { fake, bus, calls, heard } = held(["1", "2"]);
    try {
      fake.say(1, "threads.get", { id: "t" });
      await expect.poll(() => fake.taken).toHaveLength(1);
      fake.say(2, "threads.get", { id: "t" });
      await expect.poll(() => calls).toEqual(["threads.get", "threads.get"]);
      // The second answer waits behind the first. More than the outbox holds arrives, and then an event the
      // resync that is now owed covers without ever being sent.
      for (let n = 0; n < OUTBOX_LIMIT + 5; n++) bus.publishThread(entry("t", n, `w${n}`), "t");
      bus.publishThread(entry("t", OUTBOX_LIMIT + 100, "covered"), "t");
      while (fake.waiting) fake.release();
      const sent = heard();
      expect(sent).toHaveLength(OUTBOX_LIMIT + 2);
      expect(sent[0]).toMatchObject({ id: 1, result: "1" });
      expect(sent[1]).toMatchObject({ id: 2, result: "2" });
      expect(sent[2]).toMatchObject({ params: { entry: { Agent: "w0" } } });
      expect(sent.at(-2)).toMatchObject({ params: { entry: { Agent: `w${OUTBOX_LIMIT - 2}` } } });
      expect(sent.at(-1)).toMatchObject({ method: "resync" });
      expect(fake.taken.some((words) => words.includes("covered"))).toBe(false);
      bus.publishThread(entry("t", OUTBOX_LIMIT + 101, "after"), "t");
      expect(heard().at(-1)).toMatchObject({ params: { entry: { Agent: "after" } } });
    } finally {
      fake.close();
    }
  });

  it("an answer goes out while no events come", async () => {
    const { fake, bus, heard } = held(["snapshot", "1"]);
    try {
      fake.say(1, "threads.get", { id: "t" });
      await expect.poll(() => fake.taken).toHaveLength(1);
      fake.release();
      bus.publishThread(entry("t", 0, "one"), "t");
      await expect.poll(() => fake.taken).toHaveLength(2);
      fake.release();
      await new Promise((resolve) => setTimeout(resolve, 50));
      fake.say(2, "threads.get", { id: "t" });
      await expect.poll(() => fake.taken).toHaveLength(3);
      expect(heard().at(-1)).toMatchObject({ id: 2, result: "1" });
    } finally {
      fake.close();
    }
  });

  it("a closed socket ends the wait for room", async () => {
    const { fake, closed, calls } = held(["1", "2"]);
    fake.say(1, "threads.get", { id: "t" });
    await expect.poll(() => fake.taken).toHaveLength(1);
    fake.say(2, "threads.get", { id: "t" });
    await expect.poll(() => calls).toEqual(["threads.get", "threads.get"]);
    fake.close();
    await expect.poll(() => closed).toHaveLength(1);
    // The room that never comes: releasing the message in flight sends nothing more, and nothing is answered.
    fake.release();
    expect(fake.taken).toHaveLength(1);
    fake.say(3, "threads.get", { id: "t" });
    expect(calls).toEqual(["threads.get", "threads.get"]);
  });

  it("only a pong answers a ping: messages do not reset the missed-ping count, and the socket is terminated within two ping cycles", async () => {
    expect([PING_MS, REVALIDATE_MS, MAX_MISSED_PINGS]).toEqual([15_000, 30_000, 2]);
    const { fake, closed } = held([], undefined, { pingIntervalMs: 10, revalidateMs: 60_000 });
    let saying: ReturnType<typeof setInterval> | undefined;
    try {
      // The first ping went out as soon as the socket opened.
      expect(fake.pings).toBe(1);
      // The client keeps talking but never pongs: that must not buy it more cycles.
      saying = setInterval(() => fake.say(99, "git.status", {}), 3);
      await expect.poll(() => fake.terminated, { timeout: 2_000 }).toBe(true);
      // One more interval ping (the second unanswered), then termination at the next cycle.
      expect(fake.pings).toBe(2);
      await expect.poll(() => closed).toHaveLength(1);
    } finally {
      if (saying !== undefined) clearInterval(saying);
      fake.close();
    }
  });

  it("a pong resets the missed-ping count, so a socket that keeps answering is never terminated", async () => {
    const { fake } = held([], undefined, { pingIntervalMs: 10, revalidateMs: 60_000 });
    const ponging = setInterval(() => fake.pong(), 3);
    try {
      await new Promise((resolve) => setTimeout(resolve, 80));
      expect(fake.terminated).toBe(false);
      expect(fake.pings).toBeGreaterThan(2);
    } finally {
      clearInterval(ponging);
    }
    // And once the pongs stop, the same socket is given the usual two cycles.
    try {
      await expect.poll(() => fake.terminated, { timeout: 2_000 }).toBe(true);
    } finally {
      fake.close();
    }
  });

  it("an outbox holding only snapshots at the limit terminates the socket", async () => {
    const { fake, closed } = held([]);
    try {
      // One snapshot is in flight (the fake never releases it), then enough replies to fill the waiting
      // outbox with snapshots alone, then one reply too many.
      for (let id = 1; id <= OUTBOX_LIMIT + 2; id++) fake.say(id, "threads.get", { id: "t" });
      await expect.poll(() => fake.terminated, { timeout: 5_000 }).toBe(true);
      await expect.poll(() => closed).toHaveLength(1);
    } finally {
      fake.close();
    }
  });
});

describe("the --pair socket", () => {
  it("answers many calls over one socket without piling up message listeners", async () => {
    const { http, auth } = await host();
    const warnings: string[] = [];
    const onWarning = (warning: Error): void => {
      if (warning.name === "MaxListenersExceededWarning") warnings.push(warning.message);
    };
    process.on("warning", onWarning);
    try {
      const conn = await connect(`${http.replace("http", "ws")}/ws?protocol=2&token=${auth.bootstrap}`, 1_000);
      try {
        for (let n = 0; n < 15; n++) expect(await conn.call("git.status")).toBe("ok");
      } finally {
        conn.close();
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(warnings).toEqual([]);
    } finally {
      process.off("warning", onWarning);
    }
  });
});

describe("tailscale", () => {
  it("is found where its app puts it when it is not on the PATH", () => {
    const bundled = join(folder, "Tailscale");
    writeFileSync(bundled, "");
    expect(locateIn(null, [join(folder, "missing"), bundled])).toBe(bundled);
    expect(locateIn("/on/path", [bundled])).toBe("/on/path");
    expect(locateIn(null, [folder])).toBeNull();
  });

  it("says whether it is connected, and as what", () => {
    const self = { Online: true, DNSName: "studio-mac.tail1234.ts.net.", TailscaleIPs: ["fd7a:115c:a1e0::1", "10.0.0.1", "100.64.0.42"] };
    expect(readStatus({ BackendState: "Running", Self: self })).toEqual({ connected: true, dnsName: "studio-mac.tail1234.ts.net", ipv4: "100.64.0.42" });
    expect(readStatus({ BackendState: "Running", Self: { ...self, Online: false } }).connected).toBe(false);
    expect(readStatus({ BackendState: "Stopped" })).toEqual({ connected: false, dnsName: null, ipv4: null });
    expect(readStatus({ BackendState: "Running" }).connected).toBe(true);
  });
});

