import init from "./m4code_web.js";

// Requests the host's own endpoints accept: same origin, JSON, and the m4code marker header.
async function post(path, body) {
  const response = await fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json", "x-m4code-request": "1" },
    body: JSON.stringify(body),
  });
  const reply = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(reply.error || `Request failed (${response.status}).`);
  return reply;
}

function deviceName() {
  const ua = navigator.userAgent;
  if (/iPhone/.test(ua)) return "iPhone";
  if (/iPad/.test(ua)) return "iPad";
  if (/Android/.test(ua)) return "Android";
  return "Browser";
}

// A pairing link (`#pair=<code>`) from the desktop QR code sets this device's cookie before the app connects.
async function pairFromLink() {
  const code = new URLSearchParams(location.hash.slice(1)).get("pair");
  if (!code) return;
  history.replaceState(null, "", location.pathname + location.search);
  try {
    await post("/api/v1/pair", { code, name: deviceName() });
  } catch (error) {
    console.warn("m4code: pairing failed:", error);
  }
}

function base64Url(text) {
  return Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
}

async function pushRegistration() {
  if (!("serviceWorker" in navigator) || !("PushManager" in window) || !("Notification" in window)) {
    throw new Error("This browser cannot show notifications. On iPhone, add m4code to your Home Screen and open it from there.");
  }
  return navigator.serviceWorker.ready;
}

// Called by the Rust UI. Resolves to whether this device currently gets alerts.
window.m4codePushEnabled = async () => {
  try {
    const registration = await pushRegistration();
    return !!(await registration.pushManager.getSubscription());
  } catch {
    return false;
  }
};

// Called by the Rust UI from a click, so the permission prompt counts as user-initiated. Resolves to a status message.
window.m4codeSetPush = async (enable) => {
  const registration = await pushRegistration();
  const existing = await registration.pushManager.getSubscription();
  if (!enable) {
    await post("/api/v1/push", { subscription: null });
    await existing?.unsubscribe();
    return "Notifications turned off.";
  }
  if ((await Notification.requestPermission()) !== "granted") {
    throw new Error("Notifications are blocked. Allow them in this browser's or phone's settings.");
  }
  const keyRes = await fetch("/api/v1/push");
  const keyBody = await keyRes.json().catch(() => ({}));
  if (!keyRes.ok) throw new Error(keyBody.error || `Request failed (${keyRes.status}).`);
  const subscription = existing || await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: base64Url(keyBody.key) });
  await post("/api/v1/push", { subscription: subscription.toJSON() });
  return "Notifications on. Keep your computer awake to receive them.";
};

// Called by the Rust UI to pair with another m4code desktop host over Tailscale using its 6-digit code.
window.m4codePairHost = async (origin, code) => {
  const base = origin.trim().replace(/\/+$/, "");
  const infoRes = await fetch(`${base}/m4code/info`);
  if (!infoRes.ok) throw new Error(`Host info failed (${infoRes.status}).`);
  const info = await infoRes.json();
  const res = await fetch(`${base}/api/v1/pair`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-m4code-request": "1" },
    body: JSON.stringify({ code: code.trim(), name: deviceName(), return_token: true }),
  });
  const reply = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(reply.error || `Pairing failed (${res.status}).`);
  if (!reply.token) throw new Error("Host did not return an auth token.");
  return JSON.stringify({ host_id: info.host, machine: info.machine, origin: base, token: reply.token });
};

// Signals the Rust poll loop to reconnect immediately when the browser comes back online or foregrounded.
window.__m4codeReconnectSeq = 0;
const bumpReconnect = () => { window.__m4codeReconnectSeq += 1; };
window.addEventListener("online", bumpReconnect);
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") bumpReconnect();
});

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("/sw.js").catch((error) => console.warn("m4code: service worker:", error));
  // A tapped notification names its session in the hash; the app opens it from there.
  navigator.serviceWorker.addEventListener("message", (event) => {
    if (event.data?.type === "navigate" && typeof event.data.hash === "string") location.hash = event.data.hash;
  });
  navigator.clearAppBadge?.().catch(() => {});
}

await pairFromLink();
init();
