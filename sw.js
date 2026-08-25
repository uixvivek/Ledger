/* The Ledger — service worker
   Gives the installed app an offline-capable shell.
   - App files (HTML/CSS/JS/icons): network-first, so every Vercel deploy shows up
     immediately when online, with the cached copy used only as an offline fallback.
   - Fonts + the Supabase JS library (CDN): cache-first, so they keep working offline.
   - Supabase API/auth traffic: never cached — always goes straight to the network.
*/

const CACHE = 'ledger-v1';

const APP_SHELL = [
  './',
  './index.html',
  './style.css',
  './app.js',
  './manifest.json',
  './icon-192.png',
  './icon-512.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((cache) => cache.addAll(APP_SHELL))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))
      ))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;

  // Only GETs are cacheable. Let Supabase writes (POST/PATCH/DELETE) pass straight through.
  if (req.method !== 'GET') return;

  const url = new URL(req.url);

  // Live user data + auth — never serve a cached copy.
  if (url.hostname.endsWith('.supabase.co')) return;

  // Our own app files: network-first (fresh on every deploy), cache as offline fallback.
  if (url.origin === self.location.origin) {
    event.respondWith(
      fetch(req)
        .then((res) => {
          const copy = res.clone();
          caches.open(CACHE).then((cache) => cache.put(req, copy));
          return res;
        })
        .catch(async () => {
          const cached = await caches.match(req);
          if (cached) return cached;
          if (req.mode === 'navigate') return caches.match('./index.html');
          return Response.error();
        })
    );
    return;
  }

  // Cross-origin libraries + fonts (Supabase JS CDN, Google Fonts): cache-first.
  event.respondWith(
    caches.match(req).then((cached) => {
      if (cached) return cached;
      return fetch(req).then((res) => {
        if (res && (res.ok || res.type === 'opaque')) {
          const copy = res.clone();
          caches.open(CACHE).then((cache) => cache.put(req, copy));
        }
        return res;
      });
    })
  );
});