// Service worker de B2Chat: hace la web instalable como app, la abre aunque no haya red
// (con aviso de «sin conexión») y muestra las notificaciones push del servidor.
const CACHE = 'bluechat-v73';
const SHELL = [
  '/',
  '/css/style.css',
  '/js/app.js',
  '/fonts/onest-latin.woff2',
  '/fonts/unbounded-latin.woff2',
  '/fonts/geist-mono-latin.woff2',
  '/manifest.json?v=7',
  '/favicon.svg?v=6',
  '/icon.svg?v=6',
  '/icon-192.png?v=6',
  '/logo-mark.png?v=2',
  '/dino-icon.png?v=1',
  '/icon-512.png?v=6',
  '/icon-maskable.png?v=6',
  '/apple-touch-icon.png?v=6'
];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then(cache => cache.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

// Primero la red (así cada cambio del servidor se ve al momento) y la caché solo sin conexión.
// La API y las rutas internas nunca se guardan: llevan datos privados del usuario.
self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/internal/')) return;

  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res.ok && res.type === 'basic') {
          const copy = res.clone();
          caches.open(CACHE).then(cache => cache.put(req.mode === 'navigate' ? '/' : req, copy));
        }
        return res;
      })
      .catch(async () => {
        const cached = await caches.match(req.mode === 'navigate' ? '/' : req);
        return cached || Response.error();
      })
  );
});

// --------------------------------------------------------------------------
// Notificaciones push
// --------------------------------------------------------------------------
self.addEventListener('push', (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = { body: event.data ? event.data.text() : '' };
  }
  event.waitUntil(
    self.registration.showNotification(data.title || 'B2Chat', {
      body: data.body || '',
      tag: data.tag,
      renotify: !!data.tag,
      icon: '/icon-192.png?v=6',
      badge: '/icon-192.png?v=6',
      data: { sessionId: data.sessionId || null, vps: data.vps || null }
    })
  );
});

// Al tocar la notificación: abrir la app (o traerla al frente) en esa conversación
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const { sessionId, vps } = event.notification.data || {};
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const client = windows.find(c => new URL(c.url).origin === self.location.origin);
    if (client) {
      await client.focus();
      if (sessionId) client.postMessage({ type: 'open_session', sessionId, vps });
      return;
    }
    // Con varios VPS, /vps/<n> elige primero aquel donde está la conversación
    const base = vps ? `/vps/${vps}` : '/';
    await self.clients.openWindow(sessionId ? `${base}?session=${encodeURIComponent(sessionId)}` : base);
  })());
});
