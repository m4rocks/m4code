import { readStoredJson } from "@/lib/storage";

import { call } from "./api";
import { useAppStore } from "./store";

/**
 * Web Push for a paired browser, so it hears that a session needs it while the app is closed (`host::push`). A
 * browser holds one push subscription bound to one VAPID key, and every paired host must be able to reach it, so the
 * browser makes the key itself and hands each host the subscription and the key together.
 */

const STORAGE_KEY = "m4code.push";

export interface StoredPush {
  endpoint: string;
  p256dh: string;
  auth: string;
  vapidPrivate: string;
  vapidPublic: string;
}

const read = () => readStoredJson(STORAGE_KEY) as StoredPush | null;

function base64url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64urlDecode(text: string): Uint8Array<ArrayBuffer> {
  const binary = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

/**
 * The mirror of the VAPID public key and endpoint in IndexedDB, which `public/sw.js` reads during
 * `pushsubscriptionchange` — a service worker cannot read localStorage. Every write is best-effort: push must not
 * fail because the mirror cannot be written (private browsing, denied storage).
 */
const MIRROR_DB = "m4code.push";
const MIRROR_STORE = "state";
const MIRROR_KEY = "current";
/**
 * Version 2: `sw.js` may have created this database at version 1 without the `"state"` store, so the page always
 * upgrades and creates the store itself rather than trusting what is already there.
 */
const IDB_VERSION = 2;

let mirrorDbPromise: Promise<IDBDatabase> | null = null;

function openMirrorDb(): Promise<IDBDatabase> {
  if (mirrorDbPromise === null) {
    mirrorDbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(MIRROR_DB, IDB_VERSION);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains(MIRROR_STORE)) req.result.createObjectStore(MIRROR_STORE);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error ?? new Error("push mirror db open failed"));
    });
    // A failed open (denied storage, private browsing) must not poison every later call.
    mirrorDbPromise.catch(() => {
      mirrorDbPromise = null;
    });
  }
  return mirrorDbPromise;
}

async function writeMirror(run: (store: IDBObjectStore) => void): Promise<void> {
  try {
    if (typeof indexedDB === "undefined") return;
    const db = await openMirrorDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(MIRROR_STORE, "readwrite");
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("push mirror transaction failed"));
      tx.onabort = () => reject(tx.error ?? new Error("push mirror transaction aborted"));
      run(tx.objectStore(MIRROR_STORE));
    });
  } catch {
    // Best-effort: the service worker reads the mirror, but push works without it.
  }
}

function mirrorToIdb(vapidPublic: string, endpoint: string): Promise<void> {
  return writeMirror((store) => store.put({ vapidPublic, endpoint }, MIRROR_KEY));
}

function clearIdbMirror(): Promise<void> {
  return writeMirror((store) => store.delete(MIRROR_KEY));
}

export type PushState = "on" | "off" | "denied" | "unsupported";

/** Whether this browser can take push at all. iOS offers it only to the app added to the Home Screen. */
export function pushSupported(): boolean {
  return "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
}

export function pushState(): PushState {
  if (!pushSupported()) return "unsupported";
  if (Notification.permission === "denied") return "denied";
  return Notification.permission === "granted" && read() !== null ? "on" : "off";
}

export function pushEnabled(): boolean {
  return pushState() === "on";
}

/** The paired hosts this browser is connected to now; the others get the subscription when they connect. */
function openHosts(): string[] {
  return Object.values(useAppStore.getState().environments)
    .filter((env) => env.status === "open" && !env.isLocal)
    .map((env) => env.id);
}

/**
 * Tells every connected host the subscription. A host that fails stays subscribed in this browser — localStorage
 * keeps describing the live subscription truthfully, and the host self-heals via `registerPush` on its next connect.
 */
async function registerHosts(stored: StoredPush): Promise<void> {
  const hosts = openHosts();
  const sent = await Promise.allSettled(hosts.map((hostId) => call("push.subscribe", { ...stored }, hostId)));
  const failed = sent.flatMap((result, index) => (result.status === "rejected" ? [hosts[index]] : []));
  if (failed.length > 0) {
    const names = failed.map((hostId) => useAppStore.getState().environments[hostId]?.name ?? hostId);
    throw new Error(`Push is on in this browser but not on ${names.join(", ")}; it registers there on next connect.`);
  }
}

let inFlightEnable: Promise<void> | null = null;

/**
 * Asks for permission (call it from a tap: iOS refuses otherwise), subscribes, and tells every connected host.
 * Concurrent calls share one run: a double tap must not rotate the VAPID keys twice.
 */
export function enablePush(): Promise<void> {
  inFlightEnable ??= runEnablePush().finally(() => {
    inFlightEnable = null;
  });
  return inFlightEnable;
}

async function runEnablePush(): Promise<void> {
  if ((await Notification.requestPermission()) !== "granted") throw new Error("Notifications are not allowed.");
  const registration = await navigator.serviceWorker.ready;
  const stored = read();
  const current = await registration.pushManager.getSubscription();
  if (stored !== null && current?.endpoint === stored.endpoint) {
    // The browser still holds the subscription the stored row describes: nothing to rotate, just re-register hosts.
    await registerHosts(stored);
    return;
  }
  // A subscription is bound to the key it was made with, so an old one is replaced rather than reused.
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign"]);
  const privateJwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
  const publicRaw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  await current?.unsubscribe();
  let subscription: PushSubscription;
  try {
    subscription = await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: publicRaw,
    });
  } catch (error) {
    // Roll back to the old key so push keeps working, and adopt the restored subscription so localStorage, the
    // IndexedDB mirror and the open hosts all track the live rolled-back endpoint instead of the dead one.
    if (stored !== null) {
      try {
        const restored = await registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: base64urlDecode(stored.vapidPublic),
        });
        const restoredKeys = restored.toJSON().keys;
        if (restoredKeys?.p256dh && restoredKeys.auth) {
          await adoptPushSubscription(restored, { notifyHosts: true }).catch(() => undefined);
        }
      } catch {
        // Best-effort restore; the caller sees the original failure.
      }
    }
    throw error;
  }
  const keys = subscription.toJSON().keys;
  if (!keys?.p256dh || !keys.auth || !privateJwk.d) throw new Error("The browser returned an incomplete subscription.");
  const next: StoredPush = {
    endpoint: subscription.endpoint,
    p256dh: keys.p256dh,
    auth: keys.auth,
    vapidPrivate: privateJwk.d,
    vapidPublic: base64url(publicRaw),
  };
  // Persisted only now that the browser is subscribed: localStorage must never describe a subscription that failed.
  localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  await mirrorToIdb(next.vapidPublic, next.endpoint);
  await registerHosts(next);
}

export async function disablePush(): Promise<void> {
  const stored = read();
  const registration = await navigator.serviceWorker.getRegistration();
  await (await registration?.pushManager.getSubscription())?.unsubscribe();
  if (stored !== null) {
    await Promise.allSettled(openHosts().map((hostId) => call("push.unsubscribe", { endpoint: stored.endpoint }, hostId)));
  }
  // Cleared last: until the browser and the hosts let go, localStorage still describes a live subscription.
  localStorage.removeItem(STORAGE_KEY);
  await clearIdbMirror();
}

/**
 * Adopts a subscription the browser rotated on its own (Chrome, or `pushsubscriptionchange` in the service worker,
 * which posts `{ type: "pushchanged", subscription }` to the app): the endpoint and keys change, but the VAPID
 * keypair stays the stored one, so hosts keep working. Returns the row written, or null when there is no stored
 * VAPID key to adopt into.
 */
export async function adoptPushSubscription(
  subscription: PushSubscription,
  options?: { notifyHosts?: boolean },
): Promise<StoredPush | null> {
  const stored = read();
  if (stored === null) return null;
  const keys = subscription.toJSON().keys;
  if (!keys?.p256dh || !keys.auth) throw new Error("The browser returned an incomplete subscription.");
  const next: StoredPush = { ...stored, endpoint: subscription.endpoint, p256dh: keys.p256dh, auth: keys.auth };
  localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  await mirrorToIdb(next.vapidPublic, next.endpoint);
  if (options?.notifyHosts) {
    await Promise.allSettled(openHosts().map((hostId) => call("push.subscribe", { ...next }, hostId)));
  }
  return next;
}

/** How long `registerPush` waits for a service worker that is mid-update before leaving the stored row for the next connect. */
const SW_READY_TIMEOUT_MS = 2_000;

/**
 * Gives a host that just connected this browser's subscription, so a host paired after push was turned on, or one that
 * lost the row, reaches it too. A subscription the browser rotated is adopted rather than turning push off; only one
 * the browser dropped entirely turns push off here.
 */
export async function registerPush(hostId: string): Promise<void> {
  const stored = read();
  if (stored === null || !pushSupported()) return;
  let registration = await navigator.serviceWorker.getRegistration();
  if (registration === undefined) {
    // No registration can mean the service worker is mid-update at startup, not that push was turned off: wait
    // briefly for it rather than wiping a live subscription. Still nothing after the wait: leave localStorage alone.
    registration = await Promise.race([
      navigator.serviceWorker.ready,
      new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), SW_READY_TIMEOUT_MS)),
    ]);
    if (registration === undefined) return;
  }
  const current = await registration.pushManager.getSubscription();
  if (!current) {
    // A ready registration with no subscription means the browser dropped it: tell the open hosts before clearing.
    await Promise.allSettled(
      openHosts().map((openHostId) => call("push.unsubscribe", { endpoint: stored.endpoint }, openHostId)),
    );
    localStorage.removeItem(STORAGE_KEY);
    await clearIdbMirror();
    return;
  }
  const row = current.endpoint === stored.endpoint ? stored : await adoptPushSubscription(current);
  if (row === null) return;
  await call("push.subscribe", { ...row }, hostId);
}
