/* Progresio service worker v2.

 Offline hanya untuk shell aplikasi (halaman + manifest + ikon).

 Navigasi memakai network-first supaya update aplikasi selalu mengalir;
 bila offline, halaman terakhir yang tersimpan yang tampil.

 Aset shell (manifest + ikon) memakai stale-while-revalidate: tampil
 seketika dari cache, lalu diperbarui dari jaringan di latar belakang,
 supaya ikon/manifest baru tidak tertahan cache lama selamanya.

 API Worker/GAS dan semua lintas-origin tidak disentuh. */

const CACHE = 'progresio-v2';

const SHELL = ['./', './index.html', './manifest.json', './icon-192.png', './icon-512.png', './icon-512-maskable.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET') return;
  const u = new URL(e.request.url);
  if (u.origin !== self.location.origin) return;
  if (e.request.mode === 'navigate') {
    e.respondWith(
      fetch(e.request)
        .then((r) => {
          const c = r.clone();
          caches.open(CACHE).then((cc) => cc.put('./index.html', c));
          return r;
        })
        .catch(() => caches.match('./index.html'))
    );
    return;
  }
  e.respondWith(
    caches.match(e.request).then((hit) => {
      const network = fetch(e.request)
        .then((r) => {
          if (r.ok) {
            const c = r.clone();
            caches.open(CACHE).then((cc) => cc.put(e.request, c));
          }
          return r;
        })
        .catch(() => hit);
      return hit || network;
    })
  );
});
