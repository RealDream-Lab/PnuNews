const CACHE_NAME = 'pnunews-shell-v0.1.185';
const SHELL_ASSETS = [
  '/',
  '/index.html',
  '/offline.html',
  '/reader/styles.v0.1.185.css',
  '/reader/app.v0.1.185.js',
  '/shared/theme.v0.1.185.js',
  '/shared/dock.v0.1.185.js',
  '/shared/live-plan.v0.1.185.js',
  '/shared/quick-search.v0.1.185.js',
  '/shared/bookmarks.v0.1.185.js',
  '/shared/network-error.v0.1.185.js',
  '/shared/prayer-card.v0.1.185.js',
  '/shared/praytime.v3.2.js',
  '/fonts/Vazirmatn-Regular.v1.woff2',
  '/fonts/Vazirmatn-Bold.v1.woff2',
];
// Pictures are kept in a cache of their own that is never emptied by a new version of the app (see IMAGE_CACHE below).
// The logo is the only picture the shell needs offline; it goes there once and stays.
const IMAGE_PRECACHE = ['/icons/pnu-logo.v3.png'];
const CONFIG_CACHE = 'pnunews-config-v1';
const FEED_CACHE = 'pnunews-last-feed-v2';
const IMAGE_CACHE = 'pnunews-images-v1';

async function precacheImages() {
  const cache = await caches.open(IMAGE_CACHE);
  await Promise.all(IMAGE_PRECACHE.map(async (path) => {
    const address = new URL(path, self.location.origin).href;
    if (await cache.match(address)) return;
    const response = await fetch(address);
    if (isCacheableImage(response)) await cache.put(address, response);
  }));
}

self.addEventListener('install', (event) => {
  event.waitUntil(Promise.all([
    caches.open(CACHE_NAME).then((cache) => cache.addAll(SHELL_ASSETS)),
    // a picture that cannot be fetched now must not make the whole install fail
    precacheImages().catch(() => {}),
  ]));
});

// A new version waits until the page asks for it (see the update banner in reader/app).
self.addEventListener('message', (event) => {
  if (event.data?.type === 'SKIP_WAITING') self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(caches.keys().then((keys) => Promise.all(keys
    .filter((key) => key.startsWith('pnunews-') && ![CACHE_NAME, CONFIG_CACHE, FEED_CACHE, IMAGE_CACHE].includes(key))
    .map((key) => caches.delete(key)))).then(() => self.clients.claim()));
});

// A response marked private (the internal news of a colleague, their pictures) is never kept in any cache of this device: whoever uses
// the device afterwards must not find it there.
const isPrivate = (response) => /\b(private|no-store)\b/i.test(response.headers.get('Cache-Control') || '');

function staleWhileRevalidate(request, cacheName, event) {
  const cachePromise = caches.open(cacheName);
  const update = cachePromise.then(async (cache) => {
    const response = await fetch(request);
    if (response.ok && !isPrivate(response)) await cache.put(request, response.clone());
    return response;
  }).catch(() => null);
  event.waitUntil(update.then(() => undefined));
  return cachePromise.then((cache) => cache.match(request)).then((cached) => cached || update).then((response) => response || Response.error());
}

// Pictures never change under the same address: an uploaded picture gets a new random name (media/img/...), the default covers,
// icons and logo carry a version in their name (.v1., .v3.), and a placeholder is named by its colour. So once a picture is on the
// device it is kept for good and never asked for again; a changed picture has another address and is fetched once, on first sight.
// No expiry and no limit on the count (the browser alone may clear the storage when the device runs out of space).
// Only a complete (200), public answer is kept: an internal (private / no-store) picture of a colleague, an error
// page or a partial answer is passed through and never stored.
function isCacheableImage(response) {
  return response.status === 200 && response.type !== 'opaque' && !isPrivate(response);
}

async function cacheFirstImage(request, event) {
  const cache = await caches.open(IMAGE_CACHE);
  const cached = await cache.match(request);
  if (cached) return cached;
  const response = await fetch(request);
  if (isCacheableImage(response)) event.waitUntil(cache.put(request, response.clone()).catch(() => {}));
  return response;
}

const IMAGE_PATH = /^\/(?:media\/img\/|media\/placeholder\/|covers\/|icons\/)/;

// The feed: paint from the cache first (instant on a weak mobile connection), but never leave it at that.
//  - A plain first-page request is answered from the cache and refreshed in the background for the next visit.
//  - A request carrying `live=` (the page's own "is there anything newer?" check, sent once the first page is on
//    screen, after a resume and by the live channel) always goes to the network and its answer replaces the cached
//    first page, so the next open is already current.
// The cache key never contains `live`, so a check can never evict or hide the entry the next visit will read.
const FEED_CACHE_MAX_ENTRIES = 8;

function feedCacheKey(url) {
  const key = new URL(url.href);
  key.searchParams.delete('live');
  return new Request(key.href);
}

async function fetchFeedFresh(request) {
  // `no-cache` makes the browser revalidate instead of reusing a response its HTTP cache still considers fresh.
  return fetch(request, { cache: 'no-cache' });
}

async function storeFeed(cache, key, response) {
  if (!response.ok || isPrivate(response)) return;
  await cache.put(key, response.clone());
  const keys = await cache.keys();
  await Promise.all(keys.slice(0, Math.max(0, keys.length - FEED_CACHE_MAX_ENTRIES)).map((old) => cache.delete(old)));
}

async function handleFeed(request, url, event) {
  const cache = await caches.open(FEED_CACHE);
  const key = feedCacheKey(url);

  if (url.searchParams.has('live')) {
    const response = await fetchFeedFresh(request);
    event.waitUntil(storeFeed(cache, key, response).catch(() => {}));
    return response;
  }

  const cached = await cache.match(key);
  const update = fetchFeedFresh(request).then(async (response) => {
    await storeFeed(cache, key, response);
    return response;
  }).catch(() => null);
  event.waitUntil(update.then(() => undefined));
  if (cached) return cached;
  return (await update) || Response.error();
}

self.addEventListener('fetch', (event) => {
  const request = event.request;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || request.method !== 'GET') return;

  if (request.mode === 'navigate') {
    event.respondWith(fetch(request).catch(async () => {
      const shell = await caches.match('/');
      if (url.pathname === '/' && shell) return shell;
      return await caches.match('/offline.html') || Response.error();
    }));
    return;
  }

  if (url.pathname === '/api/public/config') {
    event.respondWith(staleWhileRevalidate(request, CONFIG_CACHE, event));
    return;
  }

  if (url.pathname === '/api/public/feed') {
    // Only the first page is ever cached; later pages (cursor) always come straight from the network.
    if (url.searchParams.has('cursor')) return;
    // A colleague's feed holds internal news: straight to the network, never read from or written to a cache.
    if (url.searchParams.has('colleague')) return;
    event.respondWith(handleFeed(request, url, event));
    return;
  }

  if (IMAGE_PATH.test(url.pathname)) {
    event.respondWith(cacheFirstImage(request, event).catch(() => Response.error()));
    return;
  }

  if (SHELL_ASSETS.includes(url.pathname)) {
    event.respondWith(caches.match(request).then((cached) => cached || fetch(request)));
  }
});
