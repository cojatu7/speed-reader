// Offline support. vite.config.js fills in these two values at build time.
const VERSION = '__VERSION__'
const FILES = ['__FILES__']

// All your GitHub Pages sites share one cache storage, so include this site's path.
const PREFIX = `speed-reader:${new URL(self.registration.scope).pathname}:`
const CACHE = PREFIX + VERSION

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE).then((cache) => cache.addAll(FILES.map((f) => new Request(f, { cache: 'reload' }))))
  )
})

// A new version takes over when "Update ready" is tapped, or once every open copy
// of the app is closed.
self.addEventListener('message', (event) => {
  if (event.data === 'apply-update') self.skipWaiting()
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      for (const key of await caches.keys()) {
        if (key.startsWith(PREFIX) && key !== CACHE) await caches.delete(key)
      }
      await self.clients.claim()
    })()
  )
})

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url)
  if (event.request.method !== 'GET' || !url.href.startsWith(self.registration.scope)) return
  url.search = ''
  url.hash = ''
  if (url.pathname.endsWith('/index.html')) url.pathname = url.pathname.slice(0, -'index.html'.length)
  event.respondWith(
    caches
      .open(CACHE)
      .then((cache) => cache.match(url.href))
      .then((hit) => hit || fetch(event.request))
  )
})
