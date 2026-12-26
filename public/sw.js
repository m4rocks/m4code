// m4code's service worker, for the installed web app: it opens without a network (the last page and the scripts it
// used), shows notices the page asks for, and shows the ones hosts push while the app is closed (`host::push`).
// Plain JavaScript served as is from /sw.js, outside the bundle, so its address never changes.

const CACHE = "m4code";
/** Build files are named by content, so each is fetched once; the oldest go past this many. */
const MAX_ASSETS = 400;
/** How long a launch waits for the network's page before opening with the cached copy (fast on slow networks, fresh on Wi-Fi). */
const PAGE_WAIT_MS = 150;
const STATIC_ASSET = /^\/(?:assets\/|splash\/|icon|apple-touch-icon|favicon\.ico|manifest\.webmanifest)/;
const HTML_ASSET_RE = /(?:src|href)="(\/assets\/[^"]+)"/g;

self.addEventListener("install", (event) => {
  event.waitUntil(
    Promise.all([
      self.skipWaiting(),
      (async () => {
        try {
          const cache = await caches.open(CACHE);
          await freshPage("/", cache).refreshed;
        } catch {
          // Mobile browsers can deny Cache Storage: a cache failure must never fail the install.
        }
      })(),
    ]),
  );
});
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
  event.waitUntil(fresh.refreshed);
  const kept = await cache?.match("/").catch(() => undefined);
  if (!kept) return fresh.response.catch(() => Response.error());
  const late = new Promise((resolve) => setTimeout(() => resolve(kept), PAGE_WAIT_MS));
  return Promise.race([fresh.response.catch(() => kept), late]);
}

/**
 * Fetches the network's page, returning both the response itself (answered as soon as it arrives) and the refresh
 * that caches its assets before replacing "/", so a failed asset never points "/" at a page it cannot load.
 */
function freshPage(request, cache) {
  const response = fetch(request, { cache: "no-cache" });
  const refreshed = response
    .then(async (res) => {
      if (!cache || !res.ok || !(res.headers.get("content-type") ?? "").includes("text/html")) return;
      const copy = res.clone();
      if (await precacheHtmlAssets(cache, copy.clone())) await cache.put("/", copy);
    })
    .catch(() => {});
  return { response, refreshed };
}

/**
 * Warms every hashed asset referenced by the latest HTML so the next iOS cold launch opens fully from cache.
 * True when every referenced asset is cached, false when any could not be, so "/" is left as it was.
 */
async function precacheHtmlAssets(cache, htmlResponse) {
  const paths = namedAssets(await htmlResponse.text());
  // A page that names no build file is not the app: a captive portal or a maintenance page.
  if (paths.size === 0) return false;
  for (const path of paths) pinned.add(path);
  const cached = await Promise.all(
    [...paths].map(async (pathname) => {
      const existing = await cache.match(pathname).catch(() => null);
      if (existing) return true;
      const res = await fetch(pathname).catch(() => null);
      if (!res || !res.ok || (res.headers.get("content-type") ?? "").includes("text/html")) return false;
      try {
        await keepAsset(cache, pathname, res);
        return true;
      } catch {
        return false;
      }
    }),
  );
  return cached.every(Boolean);
}

async function asset(request, event) {
  const cache = await caches.open(CACHE).catch(() => null);
  if (!cache) return fetch(request);
  // Key by pathname so <link rel="modulepreload">, <script type="module">, and fetch() always share one entry on iOS WebKit.
  const pathname = new URL(request.url).pathname;
  const kept = (await cache.match(pathname).catch(() => null)) ?? (await cache.match(request).catch(() => null));
  if (kept) return kept;
  const response = await fetch(request);
  // A file a newer release removed comes back as the app page (the host answers every path with it): never kept as
  // the file.
  if (response.ok && !(response.headers.get("content-type") ?? "").includes("text/html")) {
    event.waitUntil(keepAsset(cache, pathname, response.clone()).catch(() => {}));
  }
  return response;
}

/** What refreshes under way still need, which no other request's write may drop. */
const pinned = new Set();

const namedAssets = (html) => new Set([...html.matchAll(HTML_ASSET_RE)].map((match) => match[1]));

/** Keeps a build file, and drops the oldest past the limit among those neither page needs. */
async function keepAsset(cache, key, response) {
  await cache.put(key, response);
  const assets = (await cache.keys()).filter((entry) => {
    const u = typeof entry === "string" ? entry : entry.url;
    return u.includes("/assets/");
  });
  const over = assets.length - MAX_ASSETS;
  if (over <= 0) return;
  const page = await cache.match("/");
  const needed = new Set([...pinned, ...namedAssets(page ? await page.text() : "")]);
  const spare = assets.filter((entry) => !needed.has(new URL(typeof entry === "string" ? entry : entry.url, self.location.origin).pathname));
  for (const entry of spare.slice(0, over)) await cache.delete(entry);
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
  // A page about to reload for a new release asks for it to be kept first, assets and all.
  if (event.data?.type === "refresh") {
    event.waitUntil(
      caches
        .open(CACHE)
        .then((cache) => freshPage("/", cache).refreshed)
        .catch(() => {})
        .then(() => event.ports[0]?.postMessage(null)),
    );
  }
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
