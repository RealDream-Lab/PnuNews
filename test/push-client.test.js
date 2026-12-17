import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const version = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const push = await import(`../public/shared/push.v${version}.js`);

const PUBLIC_KEY = Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 5)]).toString('base64url');
const KEYS = { p256dh: Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 7)]).toString('base64url'), auth: Buffer.alloc(16, 9).toString('base64url') };

// A fake browser: the globals the module touches, with a log of what happened and in which order.
function installBrowser({ userAgent = 'Mozilla/5.0 (Linux; Android 14) Chrome/126.0 Mobile Safari/537.36', pushManager = true, standalone = false, permission = 'default', answer = 'granted', existing = null, replies = {}, subscribeHangs = false } = {}) {
  const order = [];
  const storage = new Map();
  const workerCache = new Map();
  const state = { subscription: existing, permission, requests: [], replies };
  const makeSubscription = () => ({
    endpoint: 'https://fcm.googleapis.com/fcm/send/device',
    toJSON: () => ({ endpoint: 'https://fcm.googleapis.com/fcm/send/device', keys: KEYS }),
    async unsubscribe() { order.push('unsubscribe'); state.subscription = null; return true; },
  });
  const registration = {
    pushManager: {
      async getSubscription() { return state.subscription; },
      async subscribe(options) {
        order.push('subscribe');
        state.subscribeOptions = options;
        if (subscribeHangs) return new Promise(() => {});
        state.subscription = makeSubscription();
        return state.subscription;
      },
    },
  };
  const define = (name, value) => Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  const saved = {};
  for (const name of ['navigator', 'Notification', 'PushManager', 'localStorage', 'caches', 'fetch', 'matchMedia']) saved[name] = Object.getOwnPropertyDescriptor(globalThis, name);
  define('navigator', { userAgent, platform: 'Linux', maxTouchPoints: 0, standalone: undefined, serviceWorker: { ready: Promise.resolve(registration) } });
  if (standalone) define('matchMedia', () => ({ matches: true }));
  else define('matchMedia', () => ({ matches: false }));
  if (pushManager) define('PushManager', class {});
  else delete globalThis.PushManager;
  define('Notification', { permission, requestPermission: async () => { order.push('permission'); state.permission = answer; globalThis.Notification.permission = answer; return answer; } });
  define('localStorage', { getItem: (key) => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, String(value)), removeItem: (key) => storage.delete(key) });
  define('caches', { open: async () => ({ put: async (key, response) => { workerCache.set(key, await response.text()); }, delete: async (key) => workerCache.delete(key) }) });
  define('fetch', async (url, options = {}) => {
    order.push(`fetch ${options.method ?? 'GET'} ${url}`);
    state.requests.push({ url, method: options.method ?? 'GET', body: options.body ? JSON.parse(options.body) : null });
    const reply = replies[`${options.method ?? 'GET'} ${url}`] ?? { status: 200, body: { ok: true } };
    return new Response(JSON.stringify(reply.body), { status: reply.status });
  });
  return {
    order, storage, workerCache, state,
    restore() {
      for (const [name, descriptor] of Object.entries(saved)) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else delete globalThis[name];
      }
    },
  };
}

async function inBrowser(options, run) {
  const browser = installBrowser(options);
  try { await run(browser); } finally { browser.restore(); }
}

test('environment: an iPhone in a Safari tab needs the Home Screen first; the installed app and ordinary browsers can use push', async () => {
  const iphone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 Version/17.5 Mobile/15E148 Safari/604.1';
  await inBrowser({ userAgent: iphone, pushManager: false }, () => {
    assert.deepEqual({ ...push.pushEnvironment() }, { supported: false, needsInstall: true, permission: 'default' });
  });
  await inBrowser({ userAgent: iphone, pushManager: true, standalone: true }, () => {
    assert.equal(push.pushEnvironment().supported, true);
    assert.equal(push.pushEnvironment().needsInstall, false);
  });
  await inBrowser({ pushManager: false }, () => {
    assert.deepEqual({ ...push.pushEnvironment() }, { supported: false, needsInstall: false, permission: 'default' });
  });
});

test('turning on: the permission question comes first, then the subscription, then the server, and the choice is remembered', async () => {
  await inBrowser({}, async (browser) => {
    const result = await push.enablePush({ publicKey: PUBLIC_KEY, cityId: 12, scope: 'all_manual' });
    assert.deepEqual(result, { scope: 'all_manual' });
    assert.deepEqual(browser.order, ['permission', 'subscribe', 'fetch POST /api/public/push/subscribe']);
    assert.equal(browser.state.subscribeOptions.userVisibleOnly, true);
    assert.equal(browser.state.subscribeOptions.applicationServerKey.length, 65);
    assert.deepEqual(browser.state.requests[0].body, { subscription: { endpoint: 'https://fcm.googleapis.com/fcm/send/device', keys: KEYS }, city_id: 12, scope: 'all_manual' });
    assert.deepEqual(JSON.parse(browser.storage.get('pnu.push')), { on: true, city: 12, scope: 'all_manual' });
    assert.deepEqual(JSON.parse(browser.workerCache.get('/__push-prefs')), { cityId: 12, scope: 'all_manual' });
    assert.deepEqual({ ...push.storedChoice() }, { on: true, city: 12, scope: 'all_manual' });
  });
});

test('turning on: a refused permission stops everything and stores nothing', async () => {
  await inBrowser({ answer: 'denied' }, async (browser) => {
    await assert.rejects(push.enablePush({ publicKey: PUBLIC_KEY, cityId: 12 }), (error) => error.code === 'denied');
    assert.deepEqual(browser.order, ['permission']);
    assert.equal(browser.storage.size, 0);
  });
});

test('turning on: when the server refuses, a subscription made just now is withdrawn and nothing is remembered', async () => {
  await inBrowser({ replies: { 'POST /api/public/push/subscribe': { status: 409, body: { error: 'اعلان فعلاً فعال نیست.' } } } }, async (browser) => {
    await assert.rejects(push.enablePush({ publicKey: PUBLIC_KEY, cityId: 12 }), (error) => error.code === 'server' && error.message === 'اعلان فعلاً فعال نیست.');
    assert.deepEqual(browser.order, ['permission', 'subscribe', 'fetch POST /api/public/push/subscribe', 'unsubscribe']);
    assert.equal(browser.storage.size, 0);
  });
  // a subscription the browser already had is not withdrawn by a failed attempt
  const existing = { endpoint: 'https://fcm.googleapis.com/fcm/send/device', toJSON: () => ({ endpoint: 'https://fcm.googleapis.com/fcm/send/device', keys: KEYS }), unsubscribe: async () => assert.fail('must keep it') };
  await inBrowser({ existing, replies: { 'POST /api/public/push/subscribe': { status: 503, body: {} } } }, async () => {
    await assert.rejects(push.enablePush({ publicKey: PUBLIC_KEY, cityId: 12 }), (error) => error.code === 'server');
  });
});

test('turning on: a push service that never answers ends with a clear timeout instead of hanging', async () => {
  await inBrowser({ subscribeHangs: true }, async (browser) => {
    await assert.rejects(push.enablePush({ publicKey: PUBLIC_KEY, cityId: 12, timeoutMs: 20 }), (error) => error.code === 'timeout');
    assert.equal(browser.storage.size, 0);
  });
});

test('turning off: the server and the browser are told, and every stored choice is removed', async () => {
  await inBrowser({}, async (browser) => {
    await push.enablePush({ publicKey: PUBLIC_KEY, cityId: 12 });
    browser.order.length = 0;
    await push.disablePush();
    assert.deepEqual(browser.order, ['fetch POST /api/public/push/unsubscribe', 'unsubscribe']);
    assert.deepEqual(browser.state.requests.at(-1).body, { endpoint: 'https://fcm.googleapis.com/fcm/send/device' });
    assert.equal(browser.storage.size, 0);
    assert.equal(browser.workerCache.size, 0);
  });
});

test('preferences: nothing is sent unless push is on; a new center is sent and remembered; a forgotten device is registered again', async () => {
  await inBrowser({}, async (browser) => {
    assert.equal(await push.updatePushPreferences({ cityId: 5 }), false);
    assert.equal(browser.state.requests.length, 0);

    await push.enablePush({ publicKey: PUBLIC_KEY, cityId: 12 });
    browser.state.requests.length = 0;
    assert.equal(await push.updatePushPreferences({ cityId: 15 }), true);
    assert.deepEqual(browser.state.requests, [{ url: '/api/public/push/preferences', method: 'PATCH', body: { endpoint: 'https://fcm.googleapis.com/fcm/send/device', city_id: 15, scope: 'all_manual' } }]);
    assert.deepEqual(JSON.parse(browser.storage.get('pnu.push')), { on: true, city: 15, scope: 'all_manual' });
  });
  await inBrowser({ replies: { 'PATCH /api/public/push/preferences': { status: 404, body: { error: 'x' } } } }, async (browser) => {
    await push.enablePush({ publicKey: PUBLIC_KEY, cityId: 12 });
    browser.state.requests.length = 0;
    assert.equal(await push.updatePushPreferences({ scope: 'all_manual' }), true);
    assert.deepEqual(browser.state.requests.map((request) => request.method), ['PATCH', 'POST']);
    assert.equal(browser.state.requests[1].url, '/api/public/push/subscribe');
    assert.deepEqual(browser.state.requests[1].body.scope, 'all_manual');
  });
  await inBrowser({ replies: { 'PATCH /api/public/push/preferences': { status: 400, body: { error: 'x' } } } }, async (browser) => {
    await push.enablePush({ publicKey: PUBLIC_KEY, cityId: 12 });
    assert.equal(await push.updatePushPreferences({ cityId: 99 }), false);
    assert.equal(JSON.parse(browser.storage.get('pnu.push')).city, 12, 'a refused change is not remembered');
  });
});

test('state: a withdrawn permission turns push off without deleting the remembered choice', async () => {
  await inBrowser({}, async (browser) => {
    await push.enablePush({ publicKey: PUBLIC_KEY, cityId: 12 });
    assert.equal((await push.currentState()).active, true);
    globalThis.Notification.permission = 'denied';
    assert.equal((await push.currentState()).active, false);
    assert.equal(browser.storage.size, 1);
    assert.equal(browser.workerCache.size, 1);
  });
});

test('state: a missing subscription is restored and registered again when permission is still granted', async () => {
  await inBrowser({}, async (browser) => {
    await push.enablePush({ publicKey: PUBLIC_KEY, cityId: 12 });
    browser.state.subscription = null;
    browser.order.length = 0;
    browser.state.requests.length = 0;

    const status = await push.currentState({ publicKey: PUBLIC_KEY });
    assert.equal(status.active, true);
    assert.equal(status.subscriptionMissing, false);
    assert.deepEqual(browser.order, ['subscribe', 'fetch POST /api/public/push/subscribe']);
    assert.deepEqual(browser.state.requests[0].body, {
      subscription: { endpoint: 'https://fcm.googleapis.com/fcm/send/device', keys: KEYS },
      city_id: 12,
      scope: 'all_manual',
    });
    assert.deepEqual(JSON.parse(browser.storage.get('pnu.push')), { on: true, city: 12, scope: 'all_manual' });
  });
});

test('state: a failed subscription restoration keeps the remembered choice and reports the missing subscription', async () => {
  await inBrowser({}, async (browser) => {
    await push.enablePush({ publicKey: PUBLIC_KEY, cityId: 12 });
    browser.state.subscription = null;
    browser.state.replies['POST /api/public/push/subscribe'] = { status: 503, body: { error: 'temporarily unavailable' } };

    const status = await push.currentState({ publicKey: PUBLIC_KEY });
    assert.equal(status.active, false);
    assert.equal(status.subscriptionMissing, true);
    assert.equal(browser.state.subscription, null);
    assert.deepEqual(JSON.parse(browser.storage.get('pnu.push')), { on: true, city: 12, scope: 'all_manual' });
  });
});

test('config: only an enabled answer with a key counts; any failure means off', async () => {
  await inBrowser({ replies: { 'GET /api/public/push/config': { status: 200, body: { enabled: true, publicKey: 'KEY' } } } }, async () => {
    assert.deepEqual({ ...(await push.fetchPushConfig()) }, { enabled: true, publicKey: 'KEY' });
  });
  await inBrowser({ replies: { 'GET /api/public/push/config': { status: 200, body: { enabled: false } } } }, async () => {
    assert.deepEqual({ ...(await push.fetchPushConfig()) }, { enabled: false });
  });
  await inBrowser({ replies: { 'GET /api/public/push/config': { status: 500, body: {} } } }, async () => {
    assert.deepEqual({ ...(await push.fetchPushConfig()) }, { enabled: false });
  });
});

test('reader page: the row is hidden until the server and browser allow it, uses its own switch, and is wired to the center and the worker', () => {
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  assert.match(html, /<label id="push-row" class="setting-row" hidden>/);
  assert.match(html, /id="push-switch"[^>]*disabled/);
  assert.ok(!/id="push-switch"[^>]*data-pref/.test(html), 'must not go through the preferences handler of the other switches');
  const app = readFileSync(new URL(`../public/reader/app.v${version}.js`, import.meta.url), 'utf8');
  assert.match(app, /import\('\/shared\/push\.v/);
  assert.match(app, /module\.enablePush\(\{ publicKey: pushConfig\.publicKey/);
  assert.match(app, /module\.currentState\(\{ publicKey: pushConfig\.publicKey \}\)/);
  assert.match(app, /syncPushCity\(\);\n\}/);
  assert.match(app, /data\?\.type === 'pnu-open-news'/);
  assert.match(app, /renderSettings\(\) \{[\s\S]*renderPushRow\(\);/);
  // the push module is loaded on demand, never part of the first paint
  const worker = readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8');
  assert.ok(!/shared\/push\./.test(worker.slice(0, worker.indexOf('const IMAGE_CACHE'))), 'not in the shell cache');
});

test('test notification: asks the server about this very device and reports the answer or the refusal', async () => {
  await inBrowser({ replies: { 'POST /api/admin/push/test': { status: 200, body: { ok: true, status: 201, ms: 140 } } } }, async (browser) => {
    await push.enablePush({ publicKey: PUBLIC_KEY, cityId: 12 });
    browser.state.requests.length = 0;
    assert.deepEqual({ ...(await push.sendTestPush()) }, { ok: true, status: 201, ms: 140 });
    assert.deepEqual(browser.state.requests, [{ url: '/api/admin/push/test', method: 'POST', body: { endpoint: 'https://fcm.googleapis.com/fcm/send/device' } }]);
  });
  await inBrowser({ replies: { 'POST /api/admin/push/test': { status: 403, body: { error: 'فقط مدیر ارشد می‌تواند اعلان آزمایشی بفرستد.' } } } }, async () => {
    await push.enablePush({ publicKey: PUBLIC_KEY, cityId: 12 });
    await assert.rejects(push.sendTestPush(), (error) => error.code === 'server' && /مدیر ارشد/.test(error.message));
  });
  await inBrowser({}, async () => {
    await assert.rejects(push.sendTestPush(), (error) => error.code === 'none');
  });
});
