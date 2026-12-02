/// <reference lib="webworker" />
import { cleanupOutdatedCaches, precacheAndRoute, matchPrecache } from 'workbox-precaching'
import { registerRoute } from 'workbox-routing'
declare const self: ServiceWorkerGlobalScope & { __WB_MANIFEST: Array<{ url: string; revision: string }> }
cleanupOutdatedCaches()
precacheAndRoute(self.__WB_MANIFEST)
// Session links use hash routing; this also recovers a navigation when the private host is unreachable.
registerRoute(({ request }) => request.mode === 'navigate', async () => (await matchPrecache('/index.html')) || Response.error())
self.addEventListener('push', event => {
  let payload: { title?: string; body?: string; url?: string; tag?: string } = {}
  try { payload = event.data?.json() || {} } catch { /* Always display even if a payload is malformed. */ }
  const url = typeof payload.url === 'string' && payload.url.startsWith('/#/session/') ? payload.url : '/'
  event.waitUntil(self.registration.showNotification(payload.title || 'm4code', {
    body: payload.body || 'A session needs your attention.', tag: payload.tag || 'm4code', data: { url },
  }))
})
self.addEventListener('notificationclick', event => {
  event.notification.close()
  const url = new URL(event.notification.data?.url || '/', self.location.origin).href
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
    const existing = windows[0] as WindowClient | undefined
    if (existing) { await existing.navigate(url); await existing.focus() }
    else { await self.clients.openWindow(url) }
  })())
})
self.addEventListener('message', event => { if (event.data === 'SKIP_WAITING') void self.skipWaiting() })
