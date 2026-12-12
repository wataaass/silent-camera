importScripts('./js/version.js');

const CACHE_NAME = `quietcam-shell-v${self.QUIETCAM_VERSION}`;

const PRECACHE_URLS = [
  './',
  './index.html',
  './styles.css',
  './manifest.webmanifest',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/apple-touch-icon.png',
  './icons/favicon-32.png',
  './js/version.js',
  './js/isp.js',
  './js/filters.js',
  './js/storage.js',
  './js/camera.js',
  './js/capture.js',
  './js/night.js',
  './js/level.js',
  './js/stabilizer.js',
  './js/qr.js',
  './js/ocr.js',
  './js/ocr-worker.js',
  './js/docscan.js',
  './js/scan-editor.js',
  './js/ocr-links.js',
  './js/gallery.js',
  './js/main.js'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(PRECACHE_URLS))
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((key) => key !== CACHE_NAME && !key.startsWith('quietcam-ocr-'))
          .map((key) => caches.delete(key))
      )
    )
  );
  self.clients.claim();
});

// 文字認識を複数スレッドで動かすには、ページが cross-origin isolated である必要がある。
// GitHub Pages ではヘッダーを設定できないので、このアプリ自身のファイルを返すときに Service Worker が付ける。
// （外部のファイルは CORS で取るので、require-corp でも読み込める）
const ISOLATION_HEADERS = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp'
};

function withIsolation(response) {
  if (!response || response.type !== 'basic' || response.status === 0) return response;
  const headers = new Headers(response.headers);
  Object.entries(ISOLATION_HEADERS).forEach(([k, v]) => headers.set(k, v));
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers
  });
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  // 更新の確認（?check=）は毎回ネットから取り、キャッシュに残さない
  if (url.searchParams.has('check')) return;

  const isMutableAsset =
    request.mode === 'navigate' ||
    url.pathname.endsWith('/') ||
    url.pathname.endsWith('.html') ||
    url.pathname.endsWith('.js') ||
    url.pathname.endsWith('.mjs') ||
    url.pathname.endsWith('.css') ||
    url.pathname.endsWith('.webmanifest');

  const cacheKey = request.mode === 'navigate' ? './index.html' : request;

  event.respondWith(
    respond().then(withIsolation)
  );

  async function respond() {
    return caches.open(CACHE_NAME).then(async (cache) => {
      if (isMutableAsset) {
        try {
          const fresh = await fetch(request);
          if (fresh && fresh.ok && fresh.type === 'basic') {
            cache.put(cacheKey, fresh.clone());
          }
          return fresh;
        } catch {
          const cached = await cache.match(cacheKey, { ignoreSearch: request.mode === 'navigate' });
          if (cached) return cached;
          if (request.mode === 'navigate') {
            const fallback = await cache.match('./index.html');
            if (fallback) return fallback;
          }
          return new Response('Offline', {
            status: 503,
            statusText: 'Service Unavailable',
            headers: { 'Content-Type': 'text/plain; charset=utf-8' }
          });
        }
      }

      const cached = await cache.match(cacheKey);
      const networkPromise = fetch(request)
        .then((response) => {
          if (response && response.ok && response.type === 'basic') {
            cache.put(cacheKey, response.clone());
          }
          return response;
        })
        .catch(() => null);

      if (cached) {
        event.waitUntil(networkPromise);
        return cached;
      }

      const fresh = await networkPromise;
      if (fresh) return fresh;

      return new Response('Offline', {
        status: 503,
        statusText: 'Service Unavailable',
        headers: { 'Content-Type': 'text/plain; charset=utf-8' }
      });
    });
  }
});
