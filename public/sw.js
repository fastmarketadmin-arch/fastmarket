const CACHE_NAME = 'fastmarket-static-v16';
const CORE_ASSETS = [
  './',
  './index.html',
  './app.css',
  './permissions.js',
  './app.js',
  './seed-data.js',
  './manifest.json',
  './vendor/zxing.min.js',
  './vendor/read-excel-file.min.js',
  './brand/app-icon-192.png',
  './brand/fast-market-logo.png',
  './brand/favicon-64.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(CORE_ASSETS)).catch(() => {})
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/')) return;

  if (url.pathname.includes('/images/') || url.pathname.includes('/brand/')) {
    event.respondWith(
      caches.match(req).then((cached) => {
        if (cached) return cached;
        return fetch(req).then((res) => {
          if (res && res.status === 200) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((c) => c.put(req, copy));
          }
          return res;
        });
      })
    );
    return;
  }

  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res && res.status === 200) {
          const copy = res.clone();
          caches.open(CACHE_NAME).then((c) => c.put(req, copy));
        }
        return res;
      })
      .catch(() => caches.match(req))
  );
});

self.addEventListener('push', (event) => {
  let payload = {
    title: 'Alerta Fast Market',
    body: 'Tienes productos próximos a caducar. Toca para revisar.',
    tag: 'fastmarket-expiry',
    renotify: true,
    urgent: false,
    url: './?tab=caducar'
  };

  if (event.data) {
    try {
      const parsed = event.data.json();
      if (parsed && typeof parsed === 'object') {
        payload = { ...payload, ...parsed };
      }
    } catch (_) {
      try {
        payload.body = event.data.text() || payload.body;
      } catch (_2) {}
    }
  }

  const options = {
    body: payload.body,
    icon: './brand/app-icon-192.png',
    badge: './brand/favicon-64.png',
    tag: payload.tag || 'fastmarket-expiry',
    renotify: Boolean(payload.renotify),
    requireInteraction: Boolean(payload.urgent),
    vibrate: payload.urgent ? [220, 100, 220, 100, 260] : [180, 90, 180],
    data: {
      url: payload.url || './?tab=caducar',
      tab: 'caducar'
    }
  };

  event.waitUntil(self.registration.showNotification(payload.title, options));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const targetUrl = (event.notification.data && event.notification.data.url) || './?tab=caducar';

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientList) => {
      for (const client of clientList) {
        if (client.url && 'focus' in client) {
          client.postMessage({ type: 'FAST_MARKET_OPEN_TAB', tab: 'caducar' });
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
