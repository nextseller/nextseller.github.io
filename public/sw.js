const CACHE_NAME = 'nextseller-pwa-v17';
const STATIC_ASSETS = [
  '/manifest.json',
  '/icon.svg',
  '/favicon-32x32.png',
  '/logo.svg',
  '/logo-white.svg',
  '/pwa-192x192.png',
  '/pwa-512x512.png',
  '/pwa-maskable-512x512.png',
  '/apple-touch-icon.png',
  '/app.css',
  '/mobile.css',
  '/app.js',
  '/bulk-edit.js',
  '/bulk-edit.css',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(STATIC_ASSETS.map((u) => new Request(u, { cache: 'reload' }))).catch(() => null))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/') || url.pathname === '/firebase-applet-config.json') return;

  // Network-first (bypassing stale HTTP disk cache) so updates arrive immediately
  const isCodeAsset = /\.(html|js|css)$/i.test(url.pathname) || req.mode === 'navigate';
  const fetchReq = isCodeAsset ? new Request(req, { cache: 'no-store' }) : req;
  event.respondWith(
    fetch(fetchReq)
      .then((resp) => {
        if (resp && resp.ok && resp.type === 'basic') {
          const clone = resp.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(req, clone)).catch(() => null);
        }
        return resp;
      })
      .catch(() => caches.match(req).then((cached) => cached || caches.match('/m/orders/') || caches.match('/m/orders')))
  );
});

// Background Web Push Notifications (works even when app / browser is closed)
self.addEventListener('push', (event) => {
  let payload = {
    title: 'NextSeller OMS',
    body: 'Ada pembaruan pesanan atau pesan baru.',
    url: '/m/orders',
    tag: 'nextseller-push',
  };
  try {
    if (event.data) {
      const parsed = event.data.json();
      if (parsed && typeof parsed === 'object') {
        payload = { ...payload, ...parsed };
      }
    }
  } catch {
    try {
      const text = event.data ? event.data.text() : '';
      if (text) payload.body = text;
    } catch {}
  }

  event.waitUntil(
    self.registration.showNotification(String(payload.title || 'NextSeller OMS'), {
      body: String(payload.body || ''),
      icon: '/pwa-192x192.png',
      badge: '/pwa-192x192.png',
      tag: String(payload.tag || 'nextseller-push'),
      renotify: true,
      data: { url: String(payload.url || '/m/orders') },
    })
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const targetUrl = String(event.notification?.data?.url || '/m/orders');
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientsList) => {
      for (const client of clientsList) {
        if (client.url.includes(self.location.origin) && 'focus' in client) {
          client.navigate(targetUrl).catch(() => null);
          return client.focus();
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl);
      }
      return null;
    })
  );
});
