import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

// Runs public/sw.js in a sandbox with an in-memory Cache Storage and a scripted fetch(), then fires fetch events at it.
const source = readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8');
const ORIGIN = 'https://news.test';
const FIRST_PAGE = `${ORIGIN}/api/public/feed?city=7&scope=all&limit=12`;

function createWorker() {
  const stores = new Map();
  const caches = {
    async open(name) {
      if (!stores.has(name)) stores.set(name, new Map());
      const store = stores.get(name);
      return {
        async put(request, response) { store.set(request.url ?? String(request), response); },
        async addAll(paths) { for (const path of paths) store.set(new URL(path, ORIGIN).href, new Response('shell')); },
        async match(request) { const key = request.url ?? new URL(String(request), ORIGIN).href; return store.get(key)?.clone(); },
        async keys() { return [...store.keys()].map((url) => new Request(url)); },
        async delete(request) { return store.delete(request.url ?? String(request)); },
      };
    },
    async keys() { return [...stores.keys()]; },
    async delete(name) { return stores.delete(name); },
    async match() { return undefined; },
  };

  const handlers = {};
  const calls = [];
  const shown = [];
  const opened = [];
  const windows = [];
  const subscribed = [];
  const live = [];
  let failing = false;
  let serverBody = 'server-v1';
  let serverInit = { status: 200 };
  const sandbox = {
    self: {
      location: { origin: ORIGIN },
      addEventListener: (type, handler) => { handlers[type] = handler; },
      clients: { claim: async () => {}, matchAll: async () => windows, openWindow: async (url) => { opened.push(url); } },
      registration: {
        showNotification: async (title, options) => {
          shown.push({ title, options });
          // a notification stays on the screen until it is closed; one with the same tag replaces the earlier one
          const index = live.findIndex((item) => options.tag && item.tag === options.tag);
          if (index >= 0) live.splice(index, 1);
          const notification = { title, ...options, close() { const at = live.indexOf(notification); if (at >= 0) live.splice(at, 1); notification.closed = true; } };
          live.push(notification);
        },
        getNotifications: async () => { if (failing) throw new Error('not allowed'); return [...live]; },
        pushManager: { subscribe: async (options) => { subscribed.push(options); return { toJSON: () => ({ endpoint: 'https://fcm.googleapis.com/fcm/send/new', keys: { p256dh: 'k', auth: 'a' } }) }; } },
      },
      skipWaiting() {},
    },
    atob,
    Uint8Array,
    caches,
    URL,
    Request,
    Response,
    Promise,
    fetch: async (request, options = {}) => {
      calls.push({ url: request.url ?? String(request), cache: options.cache, method: options.method ?? request.method ?? 'GET', body: options.body });
      return new Response(serverBody, serverInit);
    },
  };
  vm.runInNewContext(source, sandbox);

  return {
    calls,
    shown,
    live,
    opened,
    windows,
    subscribed,
    setNotificationsFailing() { failing = true; },
    async fireEvent(type, event) {
      const waits = [];
      handlers[type]({ ...event, waitUntil(value) { waits.push(value); } });
      await Promise.all(waits);
    },
    async storePushPrefs(prefs) {
      const cache = await caches.open('pnunews-push-v1');
      await cache.put(`${ORIGIN}/__push-prefs`, new Response(JSON.stringify(prefs)));
    },
    setServerBody(value) { serverBody = value; },
    setServerInit(value) { serverInit = value; },
    cacheNames() { return [...stores.keys()]; },
    async imageKeys() { return [...(stores.get('pnunews-images-v1') ?? new Map()).keys()]; },
    async fire(type) {
      const waits = [];
      handlers[type]({ waitUntil(value) { waits.push(value); } });
      await Promise.all(waits);
    },
    async cachedBodies() {
      const store = stores.get('pnunews-last-feed-v2') ?? new Map();
      return Object.fromEntries(await Promise.all([...store].map(async ([url, response]) => [url, await response.clone().text()])));
    },
    // Fires a fetch event; `handled` is false when the worker left the request to the browser.
    async request(url) {
      const waits = [];
      let responded = null;
      handlers.fetch({
        request: new Request(url),
        respondWith(value) { responded = value; },
        waitUntil(value) { waits.push(value); },
      });
      const body = responded ? await (await responded).text() : null;
      await Promise.all(waits);
      return { handled: responded !== null, body };
    },
  };
}

test('feed: the first page is shown from the cache and refreshed in the background for the next visit', async () => {
  const worker = createWorker();
  worker.setServerBody('server-v1');
  const first = await worker.request(FIRST_PAGE);
  assert.equal(first.body, 'server-v1', 'with nothing cached the reader waits for the network');

  worker.setServerBody('server-v2');
  const second = await worker.request(FIRST_PAGE);
  assert.equal(second.body, 'server-v1', 'the cached first page paints immediately');
  assert.deepEqual(await worker.cachedBodies(), { [FIRST_PAGE]: 'server-v2' }, 'and the background refresh replaces it');
  assert.ok(worker.calls.every((call) => call.cache === 'no-cache'), 'revalidation must not be answered by the HTTP cache');
});

test('feed: a live check always reads the network and becomes the cached first page', async () => {
  const worker = createWorker();
  worker.setServerBody('server-v1');
  await worker.request(FIRST_PAGE);

  worker.setServerBody('server-v2');
  const live = await worker.request(`${FIRST_PAGE}&live=1730000000000`);
  assert.equal(live.body, 'server-v2', 'a cached answer must never satisfy a live check');
  assert.deepEqual(await worker.cachedBodies(), { [FIRST_PAGE]: 'server-v2' }, 'stored without the live parameter, so no stray entries');

  const next = await worker.request(FIRST_PAGE);
  assert.equal(next.body, 'server-v2', 'the next visit paints the newest first page');
});

test('feed: later pages are not handled and never evict the cached first page', async () => {
  const worker = createWorker();
  await worker.request(FIRST_PAGE);
  const later = await worker.request(`${FIRST_PAGE}&cursor=abc`);
  assert.equal(later.handled, false);
  assert.deepEqual(Object.keys(await worker.cachedBodies()), [FIRST_PAGE]);
});

test('feed: other cities keep their own cached first page, bounded to a handful', async () => {
  const worker = createWorker();
  for (let city = 1; city <= 12; city += 1) await worker.request(`${ORIGIN}/api/public/feed?city=${city}&scope=all&limit=12`);
  const keys = Object.keys(await worker.cachedBodies());
  assert.equal(keys.length, 8);
  assert.ok(keys.at(-1).includes('city=12'));
});

// ---- pictures: kept for good, fetched only when their address is new ----
const IMAGE = `${ORIGIN}/media/img/2026/12/${'a'.repeat(32)}-800.webp`;

test('images: a picture is fetched once and then always comes from the device, never asked for again', async () => {
  const worker = createWorker();
  worker.setServerBody('picture-v1');
  const first = await worker.request(IMAGE);
  assert.equal(first.body, 'picture-v1');
  assert.equal(worker.calls.filter((call) => call.url === IMAGE).length, 1);

  worker.setServerBody('picture-v2');
  for (let visit = 0; visit < 3; visit += 1) {
    const again = await worker.request(IMAGE);
    assert.equal(again.body, 'picture-v1', 'the stored picture is used as it is');
  }
  assert.equal(worker.calls.filter((call) => call.url === IMAGE).length, 1, 'no revalidation, no background refresh');
});

test('images: a changed picture has a new address and is fetched on first sight', async () => {
  const worker = createWorker();
  worker.setServerBody('old-picture');
  await worker.request(IMAGE);
  const changed = `${ORIGIN}/media/img/2026/12/${'b'.repeat(32)}-800.webp`;
  worker.setServerBody('new-picture');
  assert.equal((await worker.request(changed)).body, 'new-picture');
  assert.equal((await worker.request(IMAGE)).body, 'old-picture');
});

test('images: covers, placeholders and icons are kept the same way', async () => {
  const worker = createWorker();
  const urls = [`${ORIGIN}/covers/default-news.v1.800.webp`, `${ORIGIN}/media/placeholder/a0a6ab.svg`, `${ORIGIN}/icons/pnu-logo.v6.png?rev=appstore`];
  for (const url of urls) await worker.request(url);
  worker.setServerBody('changed-on-server');
  for (const url of urls) assert.equal((await worker.request(url)).body, 'server-v1');
  assert.equal(worker.calls.length, urls.length);
});

test('images: nothing expires and the number of kept pictures is not limited', async () => {
  const worker = createWorker();
  for (let index = 0; index < 150; index += 1) await worker.request(`${ORIGIN}/media/img/2026/12/${String(index).padStart(32, '0')}-400.webp`);
  assert.equal((await worker.imageKeys()).length, 150);
});

test('images: internal (private), missing and partial answers are never kept', async () => {
  const worker = createWorker();
  worker.setServerInit({ status: 200, headers: { 'Cache-Control': 'private, no-store' } });
  await worker.request(IMAGE);
  worker.setServerInit({ status: 404 });
  await worker.request(`${ORIGIN}/media/img/2026/12/${'c'.repeat(32)}-400.webp`);
  worker.setServerInit({ status: 206 });
  await worker.request(`${ORIGIN}/media/img/2026/12/${'d'.repeat(32)}-400.webp`);
  assert.deepEqual(await worker.imageKeys(), []);
});

test('images: the logo is stored once on install, and a new version of the app keeps every stored picture', async () => {
  const worker = createWorker();
  await worker.fire('install');
  const logo = `${ORIGIN}/icons/pnu-logo.v6.png?rev=appstore`;
  assert.ok((await worker.imageKeys()).includes(logo));
  await worker.request(IMAGE);

  const logoFetches = () => worker.calls.filter((call) => call.url === logo).length;
  const before = logoFetches();
  await worker.fire('install'); // the next version of the app installs
  assert.equal(logoFetches(), before, 'the logo is already on the device, so it is not fetched again');

  await worker.fire('activate');
  assert.equal((await worker.imageKeys()).length, 2, 'the cleanup of old caches leaves the pictures alone');
});

// ---- push notifications ----
const pushEvent = (payload) => ({ data: { json: () => (typeof payload === 'function' ? payload() : payload) } });

test('push: a notification shows the news title and text, in Persian right-to-left, tagged by the news', async () => {
  const worker = createWorker();
  await worker.fireEvent('push', pushEvent({ title: 'نشست شورای دانشگاه', body: 'خلاصهٔ خبر', newsId: 42 }));
  assert.equal(worker.shown.length, 1);
  const { title, options } = worker.shown[0];
  assert.equal(title, 'نشست شورای دانشگاه');
  assert.equal(options.body, 'خلاصهٔ خبر');
  assert.equal(options.lang, 'fa');
  assert.equal(options.dir, 'rtl');
  assert.equal(options.tag, 'news-42');
  assert.deepEqual(JSON.parse(JSON.stringify(options.data)), { newsId: 42, items: [{ id: 42, title: 'نشست شورای دانشگاه' }] });
});

test('push icons: the large icon stays branded and the status badge shows a Persian count', async () => {
  const worker = createWorker();
  await worker.fireEvent('push', pushEvent({ title: 'خبر', body: 'متن', newsId: 1 }));
  const { options } = worker.shown[0];
  assert.equal(options.icon, '/icons/pnu-notification-icon.v6.png?rev=appstore');
  assert.match(options.badge, /^data:image\/svg\+xml,/);
  const badge = decodeURIComponent(options.badge.slice('data:image/svg+xml,'.length));
  assert.match(badge, /<text[^>]*>۱<\/text>/);
  assert.match(badge, /fill="#fff"/);
  const root = new URL('../public', import.meta.url).pathname;
  assert.ok(readFileSync(`${root}${options.icon.split('?')[0]}`).length > 500);
});

test('push grouping: a second news folds the first into ONE notification that lists the titles and opens the feed', async () => {
  const worker = createWorker();
  await worker.fireEvent('push', pushEvent({ title: 'خبر اول', body: 'متن اول', newsId: 1 }));
  await worker.fireEvent('push', pushEvent({ title: 'خبر دوم', body: 'متن دوم', newsId: 2 }));
  assert.equal(worker.live.length, 1, 'one notification on the screen, not two');
  const digest = worker.live[0];
  assert.equal(digest.title, '۲ خبر تازه در اخبار پیام‌نور');
  assert.equal(digest.tag, 'pnu-digest');
  assert.equal(digest.renotify, true, 'it alerts again when it grows');
  assert.match(decodeURIComponent(digest.badge.slice('data:image/svg+xml,'.length)), /<text[^>]*>۲<\/text>/);
  assert.equal(digest.body, '• خبر دوم\n• خبر اول', 'newest first');
  assert.deepEqual(JSON.parse(JSON.stringify(digest.data)), { newsId: null, items: [{ id: 2, title: 'خبر دوم' }, { id: 1, title: 'خبر اول' }] });

  await worker.fireEvent('push', pushEvent({ title: 'خبر سوم', body: 'x', newsId: 3 }));
  assert.equal(worker.live.length, 1);
  assert.equal(worker.live[0].title, '۳ خبر تازه در اخبار پیام‌نور');
  assert.match(decodeURIComponent(worker.live[0].badge.slice('data:image/svg+xml,'.length)), /<text[^>]*>۳<\/text>/);
  assert.equal(worker.live[0].body, '• خبر سوم\n• خبر دوم\n• خبر اول');
});

test('push grouping: only the latest titles are listed, the rest are counted, and a repeated news does not count twice', async () => {
  const worker = createWorker();
  for (let id = 1; id <= 6; id += 1) await worker.fireEvent('push', pushEvent({ title: `خبر ${id}`, body: 'x', newsId: id }));
  assert.equal(worker.live.length, 1);
  assert.equal(worker.live[0].title, '۶ خبر تازه در اخبار پیام‌نور');
  assert.equal(worker.live[0].body, '• خبر 6\n• خبر 5\n• خبر 4\nو ۳ خبر دیگر');
  await worker.fireEvent('push', pushEvent({ title: 'خبر 6 ویرایش‌شده', body: 'x', newsId: 6 }));
  assert.equal(worker.live[0].title, '۶ خبر تازه در اخبار پیام‌نور', 'the same news is not counted again');
  for (let id = 7; id <= 20; id += 1) await worker.fireEvent('push', pushEvent({ title: `خبر ${id}`, body: 'x', newsId: id }));
  assert.equal(worker.live[0].data.items.length, 10, 'the folded list is kept short');
  assert.match(decodeURIComponent(worker.live[0].badge.slice('data:image/svg+xml,'.length)), /<text[^>]*>۹\+<\/text>/, 'more than nine news shows ۹+');
});

test('push grouping: a news after the earlier ones were dismissed is a normal single notification again', async () => {
  const worker = createWorker();
  await worker.fireEvent('push', pushEvent({ title: 'خبر اول', body: 'x', newsId: 1 }));
  await worker.fireEvent('push', pushEvent({ title: 'خبر دوم', body: 'x', newsId: 2 }));
  worker.live.length = 0; // the reader swiped it away
  await worker.fireEvent('push', pushEvent({ title: 'خبر سوم', body: 'متن سوم', newsId: 3 }));
  assert.equal(worker.live.length, 1);
  assert.equal(worker.live[0].title, 'خبر سوم');
  assert.equal(worker.live[0].tag, 'news-3');
  assert.equal(worker.live[0].body, 'متن سوم');
});

test('push grouping: a failing getNotifications or a message without a news still shows something and never throws', async () => {
  const worker = createWorker();
  worker.setNotificationsFailing?.();
  await worker.fireEvent('push', pushEvent({ title: 'بدون شناسه', body: 'x' }));
  await worker.fireEvent('push', pushEvent({ title: 'بدون شناسهٔ دوم', body: 'x' }));
  assert.equal(worker.live.length, 1, 'the same generic tag replaces itself, nothing piles up');
});

test('push click: a grouped notification opens the feed', async () => {
  const worker = createWorker();
  await worker.fireEvent('push', pushEvent({ title: 'الف', body: 'x', newsId: 1 }));
  await worker.fireEvent('push', pushEvent({ title: 'ب', body: 'x', newsId: 2 }));
  await worker.fireEvent('notificationclick', { notification: { close() {}, data: worker.live[0].data } });
  assert.deepEqual(worker.opened, ['/']);
});

test('push: a broken, empty or hostile message still shows one safe, plain notification', async () => {
  const worker = createWorker();
  await worker.fireEvent('push', { data: { json: () => { throw new SyntaxError('bad'); } } });
  await worker.fireEvent('push', {});
  await worker.fireEvent('push', pushEvent(null));
  await worker.fireEvent('push', pushEvent({ title: 12, body: ['x'], newsId: '42; alert(1)' }));
  assert.equal(worker.shown.length, 4);
  for (const { title, options } of worker.shown) {
    assert.equal(title, 'اخبار پیام‌نور');
    assert.equal(options.body, 'خبر تازه‌ای منتشر شده است.');
    assert.equal(options.tag, 'pnu-news');
    assert.equal(options.data.newsId, null);
    assert.equal(options.badge, '/icons/pnu-notification-badge.v6.png?rev=appstore');
  }
  await worker.fireEvent('push', pushEvent({ title: `خبر\u0000\n${'ب'.repeat(300)}`, body: 'c'.repeat(500), newsId: -3 }));
  const long = worker.shown.at(-1);
  assert.ok(!/[\u0000-\u001f]/.test(long.title));
  assert.ok(long.title.length <= 120 && long.options.body.length <= 200);
  assert.equal(long.options.data.newsId, null);
});

test('push click: no open window opens the feed; an open window navigates to the feed and is focused', async () => {
  const worker = createWorker();
  const click = (newsId) => ({ notification: { close() { this.closed = true; }, data: { newsId }, closed: false } });
  const first = click(42);
  await worker.fireEvent('notificationclick', first);
  assert.equal(first.notification.closed, true);
  assert.deepEqual(worker.opened, ['/']);

  let focused = 0;
  const window = {
    url: `${ORIGIN}/n/7`,
    async navigate(url) { worker.opened.push(`navigate:${url}`); return this; },
    async focus() { focused += 1; },
  };
  worker.windows.push(window);
  await worker.fireEvent('notificationclick', click(7));
  assert.equal(focused, 1);
  assert.deepEqual(worker.opened, ['/', 'navigate:/']);

  await worker.fireEvent('notificationclick', click(null));
  assert.equal(focused, 2);
  assert.deepEqual(worker.opened, ['/', 'navigate:/', 'navigate:/']);
});

test('push click: every payload opens only the feed and a window of another origin is ignored', async () => {
  const worker = createWorker();
  await worker.fireEvent('notificationclick', { notification: { close() {}, data: { newsId: '42/../../x' } } });
  await worker.fireEvent('notificationclick', { notification: { close() {}, data: null } });
  assert.deepEqual(worker.opened, ['/', '/']);
  worker.windows.push({ url: 'https://other.example/', navigate: async () => assert.fail('must not navigate it'), focus: async () => assert.fail('must not touch it') });
  await worker.fireEvent('notificationclick', { notification: { close() {}, data: { newsId: 5 } } });
  assert.deepEqual(worker.opened, ['/', '/', '/']);
});

test('push subscription change: a new subscription is registered with the stored center and kind of news', async () => {
  const worker = createWorker();
  worker.setServerBody(JSON.stringify({ enabled: true, publicKey: 'BAAA' }));
  await worker.storePushPrefs({ cityId: 12, scope: 'all_manual' });
  await worker.fireEvent('pushsubscriptionchange', {});
  assert.equal(worker.subscribed.length, 1);
  assert.equal(worker.subscribed[0].userVisibleOnly, true);
  const post = worker.calls.find((call) => call.method === 'POST');
  assert.equal(post.url, '/api/public/push/subscribe');
  assert.deepEqual(JSON.parse(post.body), { subscription: { endpoint: 'https://fcm.googleapis.com/fcm/send/new', keys: { p256dh: 'k', auth: 'a' } }, city_id: 12, scope: 'all_manual' });
});

test('push subscription change: nothing happens when push was never turned on here or the server turned it off', async () => {
  const never = createWorker();
  never.setServerBody(JSON.stringify({ enabled: true, publicKey: 'BAAA' }));
  await never.fireEvent('pushsubscriptionchange', {});
  assert.equal(never.subscribed.length, 0);
  assert.equal(never.calls.length, 0);

  const off = createWorker();
  off.setServerBody(JSON.stringify({ enabled: false }));
  await off.storePushPrefs({ cityId: 12, scope: 'important' });
  await off.fireEvent('pushsubscriptionchange', {});
  assert.equal(off.subscribed.length, 0);
  assert.ok(!off.calls.some((call) => call.method === 'POST'));
});

test('push: the stored choices survive a new version of the app, and push requests are left to the browser', async () => {
  const worker = createWorker();
  await worker.storePushPrefs({ cityId: 1, scope: 'important' });
  await worker.fire('activate');
  assert.ok(worker.cacheNames().includes('pnunews-push-v1'));
  for (const path of ['/api/public/push/config', '/api/public/push/subscribe', '/shared/push.v9.9.9.js']) {
    assert.equal((await worker.request(`${ORIGIN}${path}`)).handled, false, path);
  }
});
