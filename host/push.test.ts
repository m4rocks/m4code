import { createDecipheriv, createECDH, hkdfSync, verify } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import type { ThreadSummary } from "@/protocol/ThreadSummary";

import { encrypt, parseSubscription, payloadOf, push, type SentSubscription, vapid, verifyingKey, waitingBadge } from "./push.ts";
import { Db } from "./store/db.ts";
import type { PushSubscription } from "./store/devices.ts";

const keys = () => {
  const curve = createECDH("prime256v1");
  const open = curve.generateKeys();
  // Leading zeros count: the browser always sends 32 bytes.
  return { curve, open, secret: Buffer.concat([Buffer.alloc(32), curve.getPrivateKey()]).subarray(-32) };
};
const text = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");
const good = (rest: Partial<SentSubscription> = {}): SentSubscription => {
  const [browser, server] = [keys(), keys()];
  return {
    endpoint: "https://fcm.googleapis.com/fcm/send/abc",
    p256dh: text(browser.open),
    auth: text(Buffer.alloc(16, 7)),
    vapidPrivate: text(server.secret),
    vapidPublic: text(server.open),
    ...rest,
  };
};
const parsed = (sent = good()) => parseSubscription(sent) as PushSubscription;

describe("a subscription", () => {
  it("cannot make the host post to its own network", () => {
    for (const endpoint of [
      "https://desk.tail1.ts.net.:8734/x", "https://127.0.0.1?a=.x", "https://a.b@127.0.0.1:8443/x", "https://[::1]/x", "https://a.localhost:8734/x",
      "https://a:b@push.example.com/x", "https://10.0.0.1/x", "https://[fd7a:115c::1]:443/x", "https://router/x", "https://nas.local/x", "https://0x7f.1/x",
    ]) expect([endpoint, parseSubscription(good({ endpoint }))]).toMatchObject([endpoint, { message: "endpoint is not a push service" }]);
    expect(parseSubscription(good({ endpoint: "http://fcm.googleapis.com/x" }))).toMatchObject({ message: "endpoint is not an https URL" });
    expect(parsed()).not.toHaveProperty("message");
  });

  it("has keys of the right size that belong together", () => {
    const refused = (rest: Partial<SentSubscription>) => (parseSubscription(good(rest)) as { message?: string }).message;
    expect(refused({ auth: text(Buffer.alloc(15)) })).toBe("auth is not a 16-byte base64url value");
    expect(refused({ auth: "!".repeat(22) })).toBe("auth is not a 16-byte base64url value");
    expect(refused({ vapidPrivate: text(keys().secret) })).toBe("vapidPrivate and vapidPublic are not one P-256 key pair");
    expect(refused({ p256dh: text(Buffer.alloc(65, 4)) })).toBe("p256dh is not a P-256 public key");
    expect(parsed(good({ auth: `${text(Buffer.alloc(16, 7))}==` })).auth).toHaveLength(16);
  });
});

/** The browser's side of RFC 8291, written from the RFC rather than from `encrypt`. */
function decrypt(body: Buffer, browser: ReturnType<typeof keys>, auth: Buffer): Buffer {
  const salt = body.subarray(0, 16);
  expect(body.readUInt32BE(16)).toBe(4096);
  const length = body[20]!;
  const theirs = body.subarray(21, 21 + length);
  const sealed = body.subarray(21 + length);
  const info = Buffer.concat([Buffer.from("WebPush: info"), Buffer.from([0]), browser.open, theirs]);
  const input = Buffer.from(hkdfSync("sha256", browser.curve.computeSecret(theirs), auth, info, 32));
  const derive = (name: string, size: number) => Buffer.from(hkdfSync("sha256", input, salt, Buffer.concat([Buffer.from(name), Buffer.from([0])]), size));
  const decipher = createDecipheriv("aes-128-gcm", derive("Content-Encoding: aes128gcm", 16), derive("Content-Encoding: nonce", 12));
  decipher.setAuthTag(sealed.subarray(-16));
  const plain = Buffer.concat([decipher.update(sealed.subarray(0, -16)), decipher.final()]);
  expect(plain.at(-1)).toBe(2);
  return plain.subarray(0, -1);
}

describe("a push message", () => {
  it("opens in the browser it was sent to", () => {
    const [browser, auth] = [keys(), Buffer.alloc(16, 7)];
    expect(decrypt(encrypt(Buffer.from('{"title":"é"}'), browser.open, auth), browser, auth).toString()).toBe('{"title":"é"}');
  });

  it("is signed for the push service's origin", () => {
    const subscription = parsed(good({ endpoint: "https://web.push.apple.com/QGt1:abc" }));
    const [, token, key] = /^vapid t=(\S+), k=(\S+)$/.exec(vapid(subscription, 1_000)) ?? [];
    expect(Buffer.from(key!, "base64url")).toEqual(Buffer.from(subscription.vapidPublic));
    const [header, claims, signature] = token!.split(".") as [string, string, string];
    const checks = verify("sha256", Buffer.from(`${header}.${claims}`), { key: verifyingKey(subscription.vapidPublic), dsaEncoding: "ieee-p1363" }, Buffer.from(signature, "base64url"));
    expect(checks).toBe(true);
    expect(JSON.parse(Buffer.from(claims, "base64url").toString())).toEqual({ aud: "https://web.push.apple.com", exp: 1_000 + 12 * 3600, sub: "https://code.m4.rocks" });
  });

  it("carries at most 2000 bytes of text, cut at a character", () => {
    const { body, title } = JSON.parse(payloadOf({ threadId: "t", title: "short", body: "é".repeat(2000), kind: "failed" }, "h", 0)) as Record<string, string>;
    expect([title, body]).toEqual(["short", "é".repeat(1000)]);
  });

  it("names the host it came from and the sessions waiting on the user", () => {
    expect(JSON.parse(payloadOf({ threadId: "t", title: "T", body: "B", kind: "needsYou" }, "host-1", 3))).toEqual({
      title: "T",
      body: "B",
      threadId: "t",
      kind: "needsYou",
      hostId: "host-1",
      badge: 3,
    });
  });
});

const BLANK_THREAD = {
  projectId: null,
  cwd: "/w",
  title: "",
  harness: "claude",
  model: null,
  effort: null,
  permission: null,
  status: "stopped",
  statusReason: null,
  createdAt: 0,
  lastActivity: 0,
  lastVisitedAt: null,
  snoozedUntil: null,
  pinnedAt: null,
  closedAt: null,
  parentId: null,
  side: false,
  worktree: null,
  tokens: 0,
  costUsd: null,
  context: null,
  position: null,
  native: false,
} as const;

const thread = (fields: Partial<ThreadSummary> & { id: string }): ThreadSummary => ({ ...BLANK_THREAD, ...fields });

describe("sending", () => {
  let folder: string;
  let db: Db;
  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), "m4code-push-"));
    db = Db.open(join(folder, "state.sqlite"));
  });
  afterEach(() => {
    db.close();
    rmSync(folder, { recursive: true, force: true });
  });

  it("drops a subscription the service no longer knows, and one failure stops no other", async () => {
    const answers: Record<string, number> = { "https://a.example/gone": 410, "https://b.example/down": 503, "https://c.example/ok": 201 };
    for (const endpoint of [...Object.keys(answers), "https://d.example/unreachable"]) {
      db.addDevice(endpoint, "phone", endpoint, ["read"], null);
      db.savePushSubscription(endpoint, parsed(good({ endpoint })));
    }
    const sent: string[] = [];
    await Effect.runPromise(
      push(db, "h", { threadId: null, title: "Session", body: "Done", kind: "finished" }, (url, init) => {
        expect(init).toMatchObject({ redirect: "error", headers: { Urgency: "high" } });
        const status = answers[url];
        if (status === undefined) return Promise.reject(new Error("no route"));
        sent.push(url);
        return Promise.resolve({ status });
      }),
    );
    expect(sent.toSorted()).toEqual(Object.keys(answers));
    expect(db.pushSubscriptions().map((kept) => kept.endpoint).toSorted()).toEqual(["https://b.example/down", "https://c.example/ok", "https://d.example/unreachable"]);
  });

  it("badges the count of top-level unclosed sessions that need the user, and names its host", async () => {
    const browser = keys();
    const auth = Buffer.alloc(16, 7);
    const subscription = parsed(good({ p256dh: text(browser.open), auth: text(auth) }));
    db.addDevice(subscription.endpoint, "phone", subscription.endpoint, ["read"], null);
    db.savePushSubscription(subscription.endpoint, subscription);
    db.insertThread(thread({ id: "waiting", status: "needsYou" }));
    db.insertThread(thread({ id: "waiting-too", status: "needsYou" }));
    db.insertThread(thread({ id: "closed", status: "needsYou" }));
    db.setStamp("closed", "closed", 1);
    db.insertThread(thread({ id: "child", status: "needsYou", parentId: "waiting" }));
    db.insertThread(thread({ id: "idle", status: "idle" }));
    expect(waitingBadge(db)).toBe(2);
    let sent: Buffer | null = null;
    await Effect.runPromise(
      push(db, "host-1", { threadId: "waiting", title: "T", body: "B", kind: "needsYou" }, (_url, init) => {
        sent = Buffer.from(init.body as Uint8Array);
        return Promise.resolve({ status: 201 });
      }),
    );
    const payload = JSON.parse(decrypt(sent!, browser, auth).toString()) as Record<string, unknown>;
    expect(payload).toMatchObject({ hostId: "host-1", threadId: "waiting", badge: 2 });
  });
});
