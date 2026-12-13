import { call } from "./api";
import { useAppStore } from "./store";

/**
 * Web Push for a paired browser, so it hears that a session needs it while the app is closed (`host::push`). A
 * browser holds one push subscription bound to one VAPID key, and every paired host must be able to reach it, so the
 * browser makes the key itself and hands each host the subscription and the key together.
 */

const STORAGE_KEY = "m4code.push";

interface StoredPush {
  endpoint: string;
  p256dh: string;
  auth: string;
  vapidPrivate: string;
  vapidPublic: string;
}

function read(): StoredPush | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? (JSON.parse(raw) as StoredPush) : null;
  } catch {
    return null;
  }
}

function base64url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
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

/** Asks for permission (call it from a tap: iOS refuses otherwise), subscribes, and tells every connected host. */
export async function enablePush(): Promise<void> {
  if ((await Notification.requestPermission()) !== "granted") throw new Error("Notifications are not allowed.");
  const registration = await navigator.serviceWorker.ready;
  // A subscription is bound to the key it was made with, so an old one is replaced rather than reused.
  await (await registration.pushManager.getSubscription())?.unsubscribe();
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign"]);
  const privateJwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
  const publicRaw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  const subscription = await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: publicRaw });
  const keys = subscription.toJSON().keys;
  if (!keys?.p256dh || !keys.auth || !privateJwk.d) throw new Error("The browser returned an incomplete subscription.");
  const stored: StoredPush = {
    endpoint: subscription.endpoint,
    p256dh: keys.p256dh,
    auth: keys.auth,
    vapidPrivate: privateJwk.d,
    vapidPublic: base64url(publicRaw),
  };
  localStorage.setItem(STORAGE_KEY, JSON.stringify(stored));
  const sent = await Promise.allSettled(openHosts().map((hostId) => call("push.subscribe", { ...stored }, hostId)));
  const failed = sent.find((result) => result.status === "rejected");
  if (failed) throw failed.reason;
}

export async function disablePush(): Promise<void> {
  const stored = read();
  localStorage.removeItem(STORAGE_KEY);
  const registration = await navigator.serviceWorker.getRegistration();
  await (await registration?.pushManager.getSubscription())?.unsubscribe();
  if (stored === null) return;
  await Promise.allSettled(openHosts().map((hostId) => call("push.unsubscribe", { endpoint: stored.endpoint }, hostId)));
}

/**
 * Gives a host that just connected this browser's subscription, so a host paired after push was turned on, or one that
 * lost the row, reaches it too. A subscription the browser has since dropped turns push off here instead.
 */
export async function registerPush(hostId: string): Promise<void> {
  const stored = read();
  if (stored === null || !pushSupported()) return;
  const current = await (await navigator.serviceWorker.getRegistration())?.pushManager.getSubscription();
  if (current?.endpoint !== stored.endpoint) {
    localStorage.removeItem(STORAGE_KEY);
    return;
  }
  await call("push.subscribe", { ...stored }, hostId);
}
