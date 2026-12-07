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
  let serverBody = 'server-v1';
  let serverInit = { status: 200 };
  const sandbox = {
    self: { location: { origin: ORIGIN }, addEventListener: (type, handler) => { handlers[type] = handler; }, clients: { claim: async () => {} }, skipWaiting() {} },
    caches,
    URL,
    Request,
    Response,
    Promise,
    fetch: async (request, options = {}) => {
      calls.push({ url: request.url ?? String(request), cache: options.cache });
      return new Response(serverBody, serverInit);
    },
  };
  vm.runInNewContext(source, sandbox);

  return {
    calls,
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
  const urls = [`${ORIGIN}/covers/default-news.v1.800.webp`, `${ORIGIN}/media/placeholder/a0a6ab.svg`, `${ORIGIN}/icons/pnu-logo.v3.png`];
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
  const logo = `${ORIGIN}/icons/pnu-logo.v3.png`;
  assert.ok((await worker.imageKeys()).includes(logo));
  await worker.request(IMAGE);

  const logoFetches = () => worker.calls.filter((call) => call.url === logo).length;
  const before = logoFetches();
  await worker.fire('install'); // the next version of the app installs
  assert.equal(logoFetches(), before, 'the logo is already on the device, so it is not fetched again');

  await worker.fire('activate');
  assert.equal((await worker.imageKeys()).length, 2, 'the cleanup of old caches leaves the pictures alone');
});
