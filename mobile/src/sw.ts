/// <reference lib="webworker" />
import { cleanupOutdatedCaches, precacheAndRoute, matchPrecache } from 'workbox-precaching'
import { registerRoute } from 'workbox-routing'
declare const self: ServiceWorkerGlobalScope & {
  __WB_MANIFEST: Array<{ url: string; revision: string }>
  navigator: WorkerNavigator & { setAppBadge?: (count?: number) => Promise<void> }
}
cleanupOutdatedCaches()
precacheAndRoute(self.__WB_MANIFEST)
// Session links use hash routing; this also recovers a navigation when the private host is unreachable.
registerRoute(({ request }) => request.mode === 'navigate', async () => (await matchPrecache('/index.html')) || Response.error())
self.addEventListener('push', event => {
  let payload: { title?: string; body?: string; url?: string; tag?: string } = {}
  try { payload = event.data?.json() || {} } catch { /* Always display even if a payload is malformed. */ }
  const url = typeof payload.url === 'string' && payload.url.startsWith('/#/session/') ? payload.url : '/'
  event.waitUntil(Promise.all([
    self.registration.showNotification(payload.title || 'm4code', {
      body: payload.body || 'A session needs your attention.', tag: payload.tag || 'm4code', data: { url },
    }),
    self.navigator.setAppBadge?.(1).catch(() => {}),
  ]))
})
self.addEventListener('notificationclick', event => {
  event.notification.close()
  const raw = typeof event.notification.data?.url === 'string' ? event.notification.data.url : '/'
  const url = new URL(raw, self.location.origin).href
  const hash = raw.startsWith('/#') ? raw.slice(1) : '#/'
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
    const existing = windows[0] as WindowClient | undefined
    if (existing) {
      // On iOS standalone PWAs, postMessage switches the hash route without a full reload flash.
      existing.postMessage({ type: 'NAVIGATE', hash })
      await existing.focus().catch(() => {})
    } else {
      await self.clients.openWindow(url)
    }
  })())
})
self.addEventListener('message', event => { if (event.data === 'SKIP_WAITING') void self.skipWaiting() })
