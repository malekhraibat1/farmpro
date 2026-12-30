/* فارما برو - Service Worker
 * - ملفات assets/ المجزّأة الأسماء: cache-first (اسمها يتغير مع كل بناء فلا تحتاج رقم إصدار يدوي)
 * - التنقل (index.html): الشبكة أولاً، ولا تُخزَّن إلا استجابة ناجحة، وعند الانقطاع تُخدَم المخزّنة
 * - لا يعترض طلبات Supabase ولا أي نطاق آخر (البيانات لا تُخزَّن هنا أبداً)
 */
const SHELL_CACHE = 'pharma-pro-shell';
const ASSET_CACHE = 'pharma-pro-assets';
const SHELL = ['/', '/index.html', '/manifest.webmanifest', '/icons/icon-192.png', '/icons/icon-512.png'];

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(SHELL_CACHE)
      .then(cache => Promise.all(SHELL.map(url => fetch(url, { cache: 'reload' }).then(res => { if (res.ok) return cache.put(url, res); }).catch(() => {}))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== SHELL_CACHE && k !== ASSET_CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req)
        .then(res => {
          if (res.ok) {
            const copy = res.clone();
            caches.open(SHELL_CACHE).then(c => c.put('/index.html', copy));
          }
          return res;
        })
        .catch(() => caches.match('/index.html', { ignoreSearch: true }).then(r => r || caches.match('/', { ignoreSearch: true })))
    );
    return;
  }

  if (url.pathname.startsWith('/assets/') || url.pathname.startsWith('/icons/')) {
    event.respondWith(
      caches.match(req, { ignoreSearch: true }).then(cached => {
        if (cached) return cached;
        return fetch(req).then(res => {
          if (res.ok) {
            const copy = res.clone();
            caches.open(ASSET_CACHE).then(c => c.put(req, copy));
          }
          return res;
        });
      })
    );
  }
  // بقية الطلبات (manifest وغيرها): شبكة مباشرة بلا كاش حتى لا تقدُم
});
