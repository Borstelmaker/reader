// Offline support: keeps the app's own files on the iPad so it opens without internet.
// When you change any app file, bump VERSION so iPads pick up the new files.
const VERSION = 'reader-v1'
const FILES = [
    './',
    'index.html',
    'styles.css',
    'app.js',
    'db.js',
    'dict.js',
    'manifest.webmanifest',
    'icon-192.png',
    'icon-512.png',
    'apple-touch-icon.png',
    'sample.epub',
    'foliate-view.js',
    'foliate-epubcfi.js',
    'foliate-progress.js',
    'foliate-overlayer.js',
    'foliate-text-walker.js',
    'foliate-paginator.js',
    'foliate-fixed-layout.js',
    'foliate-epub.js',
    'foliate-mobi.js',
    'foliate-fb2.js',
    'foliate-comic-book.js',
    'foliate-search.js',
    'foliate-zip.js',
    'foliate-fflate.js',
]

self.addEventListener('install', event => {
    event.waitUntil(caches.open(VERSION).then(cache => cache.addAll(FILES)))
    self.skipWaiting()
})

self.addEventListener('activate', event => {
    event.waitUntil((async () => {
        for (const key of await caches.keys()) if (key !== VERSION) await caches.delete(key)
        await self.clients.claim()
    })())
})

// Serve the app's own files from the cache, refreshing them in the background.
// Dictionary requests (other websites) always go to the network.
self.addEventListener('fetch', event => {
    const req = event.request
    if (req.method !== 'GET' || new URL(req.url).origin !== self.location.origin) return
    event.respondWith((async () => {
        const cache = await caches.open(VERSION)
        const cached = await cache.match(req, { ignoreSearch: true })
        const network = fetch(req).then(res => {
            if (res.ok) cache.put(req, res.clone())
            return res
        }).catch(() => null)
        if (cached) {
            event.waitUntil(network)
            return cached
        }
        return (await network) ?? (req.mode === 'navigate' ? cache.match('index.html') : Response.error())
    })())
})
