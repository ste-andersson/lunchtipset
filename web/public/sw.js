// Shows notifications from the server and opens the app when one is tapped.
// There is deliberately no fetch handler or cache: the app always loads fresh.

self.addEventListener('install', () => self.skipWaiting())
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()))

self.addEventListener('push', (event) => {
  let data = {}
  try {
    data = event.data ? event.data.json() : {}
  } catch {
    // Not JSON: show it as plain text.
    data = { body: event.data ? event.data.text() : '' }
  }
  event.waitUntil(
    (async () => {
      // With the app open and in view the app shows it itself (ringing screen, new messages).
      const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
      const visible = windows.filter((w) => w.visibilityState === 'visible')
      if (visible.length > 0) {
        for (const w of visible) w.postMessage({ type: 'push', kind: data.kind })
        return
      }
      await self.registration.showNotification(data.title || 'Lunchlinjen', {
        body: data.body || '',
        icon: '/apple-touch-icon.png',
        badge: '/favicon.png',
        tag: data.tag,
        renotify: !!data.tag,
        requireInteraction: data.kind === 'call',
        data: { url: data.url || '/' },
      })
    })(),
  )
})

self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  const url = (event.notification.data && event.notification.data.url) || '/'
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
      for (const w of windows) {
        try {
          await w.navigate(url)
          return await w.focus()
        } catch {
          // Cannot navigate that window; try the next, or open a new one.
        }
      }
      await self.clients.openWindow(url)
    })(),
  )
})
