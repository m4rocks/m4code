// m4code's service worker, for the installed web app: it opens without a network (the last page and the scripts it
// used), shows notices the page asks for, and shows the ones hosts push while the app is closed (`host::push`).
// Plain JavaScript served as is from /sw.js, outside the bundle, so its address never changes.

const CACHE = "m4code";
/** Build files are named by content, so each is fetched once; the oldest go past this many. */
const MAX_ASSETS = 400;
/** How long a launch waits for the network's page before opening with the cached copy (instant on 3G, fresh on LAN/WiFi). */
const PAGE_WAIT_MS = 150;
const STATIC_ASSET = /^\/(?:assets\/|splash\/|icon|apple-touch-icon|favicon\.ico|manifest\.webmanifest)/;

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (request.mode === "navigate") event.respondWith(page(request, event));
  else if (STATIC_ASSET.test(url.pathname)) event.respondWith(asset(request, event));
});

/**
 * The network's page when it answers in time, so a new release shows at once; the last one kept when it does not. A
 * late answer is still kept, for the next launch.
 */
async function page(request, event) {
  // Mobile browsers can deny Cache Storage or evict it under storage pressure.
  // A cache failure must never turn a valid network response into a failed launch.
  const cache = await caches.open(CACHE).catch(() => null);
  const fresh = freshPage(request, cache);
  event.waitUntil(fresh.catch(() => {}));
  const kept = await cache?.match("/").catch(() => undefined);
  if (!kept) return fresh.catch(() => Response.error());
  const late = new Promise((resolve) => setTimeout(() => resolve(kept), PAGE_WAIT_MS));
  return Promise.race([fresh.catch(() => kept), late]);
}

async function freshPage(request, cache) {
  const response = await fetch(request, { cache: "no-cache" });
  if (response.ok && (response.headers.get("content-type") ?? "").includes("text/html")) {
    await cache?.put("/", response.clone()).catch(() => {});
  }
  return response;
}

async function asset(request, event) {
  const cache = await caches.open(CACHE).catch(() => null);
  if (!cache) return fetch(request);
  const kept = await cache.match(request).catch(() => null);
  if (kept) {
    // Put back at the end, so the oldest dropped below are the ones no release uses any more.
    event.waitUntil(cache.put(request, kept.clone()).catch(() => {}));
    return kept;
  }
  const response = await fetch(request);
  // A file a newer release removed comes back as the app page (the host answers every path with it): never kept as
  // the file.
  if (response.ok && !(response.headers.get("content-type") ?? "").includes("text/html")) {
    event.waitUntil(keepAsset(cache, request, response.clone()).catch(() => {}));
  }
  return response;
}

async function keepAsset(cache, request, response) {
  await cache.put(request, response);
  const assets = (await cache.keys()).filter((key) => new URL(key.url).pathname.startsWith("/assets/"));
  for (const key of assets.slice(0, Math.max(0, assets.length - MAX_ASSETS))) await cache.delete(key);
}

/** One notice per session: a newer one replaces the last, and still alerts. */
function show(notice) {
  const threadId = notice.threadId ?? null;
  return self.registration.showNotification(notice.title || "m4code", {
    body: notice.body ?? "",
    icon: "/icon-192.png",
    tag: threadId ?? undefined,
    renotify: threadId !== null,
    data: { threadId },
  });
}

self.addEventListener("push", (event) => {
  let notice = {};
  try {
    notice = event.data?.json() ?? {};
  } catch {
    // An unreadable payload still shows something: a push that shows nothing gets the subscription dropped on iOS.
  }
  const badge = "setAppBadge" in self.navigator ? self.navigator.setAppBadge().catch(() => {}) : Promise.resolve();
  event.waitUntil(Promise.all([show(notice), badge]));
});

/** The page asks here rather than with `new Notification`, which Android refuses. */
self.addEventListener("message", (event) => {
  if (event.data?.type === "notify") event.waitUntil(show(event.data));
});

/** Opens the session the notice is about, in the app's window if one is open. */
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const threadId = event.notification.data?.threadId ?? null;
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      const open = windows[0];
      if (open) {
        await open.focus();
        if (threadId !== null) open.postMessage({ type: "openThread", threadId });
        return;
      }
      await self.clients.openWindow(threadId === null ? "/" : `/?thread=${encodeURIComponent(threadId)}`);
    })(),
  );
});
