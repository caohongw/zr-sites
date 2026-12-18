/* 财税通 PWA 离线壳：单文件应用，预缓存外壳与图标，离线可打开。 */
const VERSION = 'zr-finance-pwa-v2.1.0';
const SHELL = [
  './',
  './index.html',
  './manifest.webmanifest',
  './icons/icon-180.png',
  './icons/icon-192.png',
  './icons/icon-512.png'
];

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(VERSION)
      .then((c) => Promise.all(SHELL.map((u) => c.add(u).catch(() => null))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== location.origin) return;

  e.respondWith((async () => {
    const cache = await caches.open(VERSION);
    const isNav = req.mode === 'navigate' || (req.headers.get('accept') || '').includes('text/html');
    let cached = await cache.match(req, { ignoreSearch: true });
    if (!cached && isNav) {
      cached = (await cache.match('./index.html', { ignoreSearch: true })) ||
               (await cache.match('./', { ignoreSearch: true }));
    }
    const net = fetch(req).then((res) => {
      if (res && res.ok) cache.put(req, res.clone());
      return res;
    }).catch(() => null);
    if (cached) {
      try {
        const fresh = await Promise.race([net, new Promise((_, rej) => setTimeout(() => rej(new Error('t')), 3000))]);
        if (fresh && fresh.ok) return fresh;
        return cached;
      } catch (err) {
        return cached;
      }
    }
    return (await net) || new Response('离线且未缓存', { status: 504 });
  })());
});
