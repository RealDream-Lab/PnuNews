const CACHE_NAME = 'pnunews-shell-v1.0.37';
const SHELL_ASSETS = [
  '/',
  '/index.html',
  '/offline.html',
  '/reader/styles.v1.0.37.css',
  '/reader/app.v1.0.37.js',
  '/shared/theme.v1.0.37.js',
  '/shared/dock.v1.0.37.js',
  '/shared/live-plan.v1.0.37.js',
  '/shared/quick-search.v1.0.37.js',
  '/shared/bookmarks.v1.0.37.js',
  '/shared/network-error.v1.0.37.js',
  '/shared/prayer-card.v1.0.37.js',
  '/shared/praytime.v3.2.js',
  '/fonts/Vazirmatn-Regular.v1.woff2',
  '/fonts/Vazirmatn-Bold.v1.woff2',
];
// Pictures are kept in a cache of their own that is never emptied by a new version of the app (see IMAGE_CACHE below).
// The logo is the only picture the shell needs offline; it goes there once and stays.
const IMAGE_PRECACHE = ['/icons/pnu-logo.v6.png?rev=appstore'];
const CONFIG_CACHE = 'pnunews-config-v1';
const FEED_CACHE = 'pnunews-last-feed-v2';
const IMAGE_CACHE = 'pnunews-images-v1';
// The reader's push choices (center and kind of news) for the worker alone: a worker has no localStorage, and after the browser renews
// an expired push subscription it needs them to register the new one. Written by the page, never fetched.
const PUSH_CACHE = 'pnunews-push-v1';
const PUSH_PREFS_KEY = '/__push-prefs';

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
    .filter((key) => key.startsWith('pnunews-') && ![CACHE_NAME, CONFIG_CACHE, FEED_CACHE, IMAGE_CACHE, PUSH_CACHE].includes(key))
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

// ---------- Push notifications ----------
// The server sends a small JSON: { title, body, newsId }. A browser demands a visible notification for every push, so even a broken or
// empty message shows a generic one. Text is shown as plain text (a notification cannot hold markup) and kept short.
// The large icon is the logo on the dark brand colour (the golden logo alone fades on a light notification card); the badge is the
// small status-bar icon: one flat colour on transparent, because Android uses only its alpha and tints it to suit the bar.
const NOTIFICATION_ICON = '/icons/pnu-notification-icon.v6.png?rev=appstore';
const NOTIFICATION_BADGE = '/icons/pnu-notification-badge.v6.png?rev=appstore';
const DIGEST_TAG = 'pnu-digest';
const MAX_DIGEST_ITEMS = 10;
const DIGEST_LINES = 3;

function plainText(value, max) {
  return typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max) : '';
}

const validNewsId = (value) => (Number.isSafeInteger(value) && value > 0 ? value : null);

function notificationBadge(count) {
  if (count < 1) return NOTIFICATION_BADGE;
  const label = count > 9 ? '۹+' : count.toLocaleString('fa-IR');
  const fontSize = count > 9 ? 44 : 72;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 96"><text x="48" y="68" text-anchor="middle" font-family="sans-serif" font-size="${fontSize}" font-weight="700" fill="#fff" direction="ltr" unicode-bidi="bidi-override">${label}</text></svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

// Web notifications have no grouping of their own, so this worker does it: when a news arrives while earlier ones are still on the
// screen, they are folded into ONE notification («۳ خبر تازه») listing the latest titles, instead of piling up one by one. A single
// news stays a normal notification that opens that news. Each notification carries its news ({ id, title }) so a later one can merge them.
function earlierItems(notifications) {
  const items = [];
  for (const notification of notifications) {
    for (const item of notification.data?.items ?? []) {
      const id = validNewsId(item?.id);
      if (id) items.push({ id, title: plainText(item.title, 90) });
    }
  }
  return items;
}

async function showPush(event) {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = {};
  }
  if (!data || typeof data !== 'object') data = {};
  const newsId = validNewsId(data.newsId);
  const title = plainText(data.title, 120) || 'اخبار پیام‌نور';
  const body = plainText(data.body, 200) || 'خبر تازه‌ای منتشر شده است.';
  const common = { icon: NOTIFICATION_ICON, lang: 'fa', dir: 'rtl' };

  let earlier = [];
  try {
    earlier = await self.registration.getNotifications();
  } catch {
    earlier = [];
  }
  const items = newsId ? [{ id: newsId, title: plainText(data.title, 90) || title }, ...earlierItems(earlier).filter((item) => item.id !== newsId)].slice(0, MAX_DIGEST_ITEMS) : [];

  if (items.length > 1) {
    for (const notification of earlier) notification.close();
    const lines = items.slice(0, DIGEST_LINES).map((item) => `• ${item.title}`);
    if (items.length > DIGEST_LINES) lines.push(`و ${(items.length - DIGEST_LINES).toLocaleString('fa-IR')} خبر دیگر`);
    await self.registration.showNotification(`${items.length.toLocaleString('fa-IR')} خبر تازه در اخبار پیام‌نور`, {
      ...common,
      badge: notificationBadge(items.length),
      body: lines.join('\n'),
      tag: DIGEST_TAG,
      renotify: true,
      data: { newsId: null, items },
    });
    return;
  }
  await self.registration.showNotification(title, {
    ...common,
    badge: notificationBadge(items.length),
    body,
    // the same news never stacks twice; a new one is a new notification
    tag: newsId ? `news-${newsId}` : 'pnu-news',
    data: { newsId, items },
  });
}

self.addEventListener('push', (event) => event.waitUntil(showPush(event)));

// A tap always opens the feed, even when a news-specific notification was grouped with others.
async function openFeed() {
  const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  const open = windows.find((client) => new URL(client.url).origin === self.location.origin);
  if (open) {
    let target = open;
    try { target = await open.navigate('/') ?? open; } catch { target = null; }
    if (target) {
      try { await target.focus(); } catch { /* the browser may refuse to focus */ }
      return;
    }
  }
  await self.clients.openWindow('/');
}

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil(openFeed());
});

function base64UrlToBytes(value) {
  const raw = atob(value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (value.length % 4)) % 4));
  return Uint8Array.from(raw, (char) => char.charCodeAt(0));
}

// The browser replaced or dropped the subscription (some browsers do after a long time): register a new one with the choices the
// page stored, so the reader keeps getting notifications without opening the app. Nothing stored means push was never turned on here.
async function renewSubscription() {
  const cache = await caches.open(PUSH_CACHE);
  const stored = await cache.match(new URL(PUSH_PREFS_KEY, self.location.origin).href);
  if (!stored) return;
  const prefs = await stored.json();
  const config = await (await fetch('/api/public/push/config')).json();
  if (!config.enabled || !config.publicKey) return;
  const subscription = await self.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: base64UrlToBytes(config.publicKey) });
  await fetch('/api/public/push/subscribe', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ subscription: subscription.toJSON(), city_id: prefs.cityId, scope: prefs.scope }),
  });
}

self.addEventListener('pushsubscriptionchange', (event) => event.waitUntil(renewSubscription().catch(() => {})));
