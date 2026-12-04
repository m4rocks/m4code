// Shows the host's Web Push alerts and opens the session a tapped alert names.
self.addEventListener("push", (event) => {
  let payload = {};
  try {
    payload = event.data?.json() || {};
  } catch {
    // Always show something, even when the payload is malformed.
  }
  const url = typeof payload.url === "string" && payload.url.startsWith("/#session=") ? payload.url : "/";
  event.waitUntil(Promise.all([
    self.registration.showNotification(payload.title || "m4code", {
      body: payload.body || "A session needs your attention.",
      tag: payload.tag || "m4code",
      data: { url },
    }),
    self.navigator.setAppBadge?.(1).catch(() => {}),
  ]));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const raw = typeof event.notification.data?.url === "string" ? event.notification.data.url : "/";
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    if (windows[0]) {
      // The open app switches to the session through its URL hash, without reloading.
      windows[0].postMessage({ type: "navigate", hash: raw.startsWith("/#") ? raw.slice(1) : "" });
      await windows[0].focus().catch(() => {});
    } else {
      await self.clients.openWindow(new URL(raw, self.location.origin).href);
    }
  })());
});
