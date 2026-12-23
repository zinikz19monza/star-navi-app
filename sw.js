/**
 * sw.js — StarNavi Service Worker
 * アプリ本体・Astronomy Engine・内蔵天体カタログJSONをキャッシュし、
 * 電波圏外（オフライン）でも起動・天体検索・方角ナビが動作するようにする。
 */
'use strict';

const CACHE_NAME = 'starnavi-shell-v2';
const APP_SHELL_ASSETS = [
  './',
  './index.html',
  './manifest.json',
  './css/styles.css',
  './vendor/astronomy.browser.min.js',
  './data/catalog.json',
  './js/catalog.js',
  './js/astro.js',
  './js/sensors.js',
  './js/weather.js',
  './js/radar-view.js',
  './js/map-canvas.js',
  './js/app.js',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(APP_SHELL_ASSETS))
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

  // External live weather / radar API requests: let network run (app handles caching & silent fallback)
  if (url.origin !== self.location.origin) {
    return;
  }

  // Same-origin app shell & catalog: Cache-first with background network update
  event.respondWith(
    caches.match(req).then((cached) => {
      const networkFetch = fetch(req)
        .then((res) => {
          if (res && res.status === 200) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(req, copy));
          }
          return res;
        })
        .catch(() => cached || caches.match('./index.html'));

      return cached || networkFetch;
    })
  );
});
