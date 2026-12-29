import { createCipheriv, createECDH, createPrivateKey, createPublicKey, hkdfSync, type KeyObject, randomBytes, sign } from "node:crypto";

import { Effect } from "effect";

import { type Failure, failure, messageOf } from "./base/errors.ts";
import { firstBytes } from "./base/text.ts";
import type { News } from "./core/notify.ts";
import type { Db } from "./store/db.ts";
import type { PushSubscription } from "./store/devices.ts";

/**
 * Web Push to paired browsers, so a phone hears that a session needs it while the app is closed. Each message is encrypted
 * for the browser (RFC 8291, `aes128gcm`) and signed with a VAPID key (RFC 8292) that the browser made for itself and
 * handed every host it pairs with: a browser holds one push subscription bound to one key, and every host must be able to
 * reach it.
 */

const CURVE = "prime256v1";

function httpsUrl(endpoint: string): URL | null {
  const url = URL.canParse(endpoint) ? new URL(endpoint) : null;
  return url?.protocol === "https:" ? url : null;
}

/** Push services are public names (fcm.googleapis.com, web.push.apple.com): an address or a local name would make this host
 * post to something on its own network every time a session needs someone. */
function isPushService(url: URL): boolean {
  const name = url.hostname.replace(/\.+$/, "").toLowerCase();
  const address = url.hostname.startsWith("[") || /^[\d.]+$/.test(name);
  const local = [".local", ".localhost", ".ts.net"].some((end) => name.endsWith(end));
  return url.username === "" && url.password === "" && !address && name.includes(".") && !local;
}

function signingKey(secret: Uint8Array, open: Uint8Array): KeyObject | null {
  try {
    const curve = createECDH(CURVE);
    curve.setPrivateKey(secret);
    if (!curve.getPublicKey().equals(open)) return null;
    const jwk = { kty: "EC", crv: "P-256", d: base64(secret), x: base64(open.subarray(1, 33)), y: base64(open.subarray(33)) };
    return createPrivateKey({ key: jwk, format: "jwk" });
  } catch {
    return null;
  }
}

const base64 = (bytes: Uint8Array | string): string => Buffer.from(bytes).toString("base64url");

/** A subscription as a browser sends it. */
export type SentSubscription = Readonly<Record<keyof PushSubscription, string>>;

/** Decoded and checked, so nothing malformed reaches the table; or which part is wrong. */
export function parseSubscription(sent: SentSubscription): PushSubscription | Failure {
  const url = httpsUrl(sent.endpoint);
  if (url === null) return failure("endpoint is not an https URL");
  if (!isPushService(url)) return failure("endpoint is not a push service");
  const decoded: Record<string, Uint8Array> = {};
  for (const [name, length] of [["p256dh", 65], ["auth", 16], ["vapidPrivate", 32], ["vapidPublic", 65]] as const) {
    const bytes = /^[\w-]*=*$/.test(sent[name]) ? Buffer.from(sent[name], "base64url") : null;
    if (bytes?.length !== length) return failure(`${name} is not a ${length}-byte base64url value`);
    decoded[name] = bytes;
  }
  const subscription = { endpoint: sent.endpoint, ...decoded } as unknown as PushSubscription;
  if (signingKey(subscription.vapidPrivate, subscription.vapidPublic) === null) {
    return failure("vapidPrivate and vapidPublic are not one P-256 key pair");
  }
  try {
    encrypt(Buffer.alloc(0), subscription.p256dh, subscription.auth);
  } catch {
    return failure("p256dh is not a P-256 public key");
  }
  return subscription;
}

/** The body of one push message: `payload` in a single `aes128gcm` record, keyed by a fresh key agreed with the browser's
 * `p256dh` key and mixed with its `auth` secret. */
export function encrypt(payload: Uint8Array, theirs: Uint8Array, auth: Uint8Array): Buffer {
  const curve = createECDH(CURVE);
  const ours = curve.generateKeys();
  const shared = curve.computeSecret(theirs);
  const salt = randomBytes(16);
  // RFC 8291 §3.4: the input key comes from the shared secret, salted with the auth secret, over both public keys.
  const input = hkdfSync("sha256", shared, auth, Buffer.concat([Buffer.from("WebPush: info\0"), theirs, ours]), 32);
  // RFC 8188 §2.2: the content key and nonce, from the input key and this message's salt.
  const key = hkdfSync("sha256", Buffer.from(input), salt, "Content-Encoding: aes128gcm\0", 16);
  const nonce = hkdfSync("sha256", Buffer.from(input), salt, "Content-Encoding: nonce\0", 12);
  const cipher = createCipheriv("aes-128-gcm", Buffer.from(key), Buffer.from(nonce));
  // A 2 ends the last record, which is the only one.
  const record = Buffer.concat([cipher.update(payload), cipher.update(Buffer.from([2])), cipher.final(), cipher.getAuthTag()]);
  const size = Buffer.alloc(4);
  size.writeUInt32BE(4096);
  return Buffer.concat([salt, size, Buffer.from([ours.length]), ours, record]);
}

/** The `Authorization` header: a 12-hour token for the push service's origin, and the key that verifies it. */
export function vapid(subscription: PushSubscription, nowSeconds: number): string {
  const url = httpsUrl(subscription.endpoint);
  const key = signingKey(subscription.vapidPrivate, subscription.vapidPublic);
  if (url === null || key === null) throw new Error("the VAPID key is not usable");
  // Apple's push service refuses a token without a contact; the app's address is the one it has.
  const claims = { aud: url.origin, exp: nowSeconds + 12 * 3600, sub: "https://code.m4.rocks" };
  const input = `${base64('{"typ":"JWT","alg":"ES256"}')}.${base64(JSON.stringify(claims))}`;
  const signature = sign("sha256", Buffer.from(input), { key, dsaEncoding: "ieee-p1363" });
  return `vapid t=${input}.${base64(signature)}, k=${base64(subscription.vapidPublic)}`;
}

/** The key that checks a token, for tests. */
export const verifyingKey = (open: Uint8Array): KeyObject =>
  createPublicKey({ key: { kty: "EC", crv: "P-256", x: base64(open.subarray(1, 33)), y: base64(open.subarray(33)) }, format: "jwk" });

/** The sessions waiting on the user, counted exactly as the client's icon badge counts them (`waitingCount` in
 * `src/runtime/appBadge.ts`): top-level, unclosed, and needing an answer. Every push carries the count, so the
 * browser can badge its icon while the app is closed. */
export const waitingBadge = (db: Db): number =>
  db.threads().filter((thread) => thread.status === "needsYou" && thread.parentId === null && thread.closedAt === null).length;

/** The most of a notice's text a push carries: push services take about 4 KB, and a failed turn's reason can be a whole
 * error log. The session holds the rest. */
const MAX_TEXT = 2_000;

export const payloadOf = (news: News, hostId: string, badge: number): string =>
  JSON.stringify({ title: firstBytes(news.title, MAX_TEXT), body: firstBytes(news.body, MAX_TEXT), threadId: news.threadId, kind: news.kind, hostId, badge });

export type Post = (url: string, init: RequestInit) => Promise<{ readonly status: number }>;

/** Send a notice to every subscribed browser. A subscription the push service no longer knows (the browser unsubscribed, or
 * the app was removed) is dropped. */
export const push = (db: Db, hostId: string, news: News, post: Post = fetch): Effect.Effect<void> =>
  Effect.gen(function* () {
    const payload = Buffer.from(payloadOf(news, hostId, waitingBadge(db)));
    yield* Effect.forEach(db.pushSubscriptions(), (subscription) => sendOne(db, subscription, payload, post), { concurrency: 8, discard: true });
  });

const sendOne = (db: Db, subscription: PushSubscription, payload: Buffer, post: Post): Effect.Effect<void> =>
  Effect.gen(function* () {
    const { status } = yield* Effect.tryPromise({
      try: (signal) =>
        post(subscription.endpoint, {
          method: "POST",
          headers: {
            Authorization: vapid(subscription, Math.floor(Date.now() / 1000)),
            "Content-Encoding": "aes128gcm",
            "Content-Type": "application/octet-stream",
            // A day: a notice older than that is no longer news.
            TTL: "86400",
            Urgency: "high",
          },
          body: new Uint8Array(encrypt(payload, subscription.p256dh, subscription.auth)),
          // The endpoint was checked when it was stored; where it might send us on was not.
          redirect: "error",
          signal,
        }),
      catch: (error) => failure(messageOf(error), error),
    }).pipe(Effect.timeoutOrElse({ duration: "15 seconds", orElse: () => failure("the push service did not answer") }));
    if (status === 404 || status === 410) db.removePushSubscription(subscription.endpoint);
    else if (status < 200 || status > 299) return yield* failure(`the push service answered ${status}`);
  }).pipe(
    Effect.catch((error) => Effect.logWarning("a push notification was not sent", { to: httpsUrl(subscription.endpoint)?.origin, why: error.message })),
  );
