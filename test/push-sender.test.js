import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createPushSender } from '../src/push/sender.js';
import { createTestSend, TEST_PAYLOAD } from '../src/push/test-send.js';
import { endpointHash } from '../src/push/subscriptions.js';

const config = { push: { publicKey: 'PUB', privateKey: 'PRIV', subject: 'mailto:a@pnu.ac.ir', proxy: '' } };
const endpoint = 'https://fcm.googleapis.com/fcm/send/secret-device-token-0123456789abcdef0123456789';
const row = { id: 7, endpoint, p256dh: 'P', auth: 'A' };

function fakeWebPush({ fail = null, status = 201 } = {}) {
  const calls = [];
  const module = {
    setVapidDetails: (...args) => calls.push({ setVapid: args }),
    async sendNotification(subscription, payload, options) {
      calls.push({ subscription, payload, options });
      if (fail) throw Object.assign(new Error(fail.message ?? 'failed'), fail);
      return { statusCode: status };
    },
  };
  return { calls, importWebPush: async () => ({ default: module }) };
}

test('sender: sends the JSON with the VAPID details, a time to live and the timeout, and reports the status', async () => {
  const lib = fakeWebPush();
  const sender = createPushSender({ config, importWebPush: lib.importWebPush });
  assert.equal(sender.configured(), true);
  const result = await sender.send(row, { title: 'ت', newsId: 3 }, { ttl: 600, urgency: 'high', topic: 'news-3' });
  assert.deepEqual({ ...result, ms: 0 }, { ok: true, status: 201, gone: false, ms: 0 });
  assert.deepEqual(lib.calls[0].setVapid, ['mailto:a@pnu.ac.ir', 'PUB', 'PRIV']);
  const { subscription, payload, options } = lib.calls[1];
  assert.deepEqual(subscription, { endpoint, keys: { p256dh: 'P', auth: 'A' } });
  assert.deepEqual(JSON.parse(payload), { title: 'ت', newsId: 3 });
  assert.deepEqual(options, { TTL: 600, urgency: 'high', topic: 'news-3', timeout: 15000 });
  await sender.send(row, {});
  assert.equal(lib.calls.filter((call) => call.setVapid).length, 1, 'the VAPID details are set once');
});

test('sender: an optional proxy is passed to the library', async () => {
  const lib = fakeWebPush();
  const sender = createPushSender({ config: { push: { ...config.push, proxy: 'http://127.0.0.1:8118' } }, importWebPush: lib.importWebPush });
  await sender.send(row, {});
  assert.equal(lib.calls[1].options.proxy, 'http://127.0.0.1:8118');
});

test('sender: 404 and 410 mean the subscription is gone; other failures are plain failures; no answer holds the address or a key', async () => {
  for (const [status, gone] of [[404, true], [410, true], [429, false], [500, false], [403, false]]) {
    const sender = createPushSender({ config, importWebPush: fakeWebPush({ fail: { statusCode: status, body: `rejected ${endpoint} p256dh=P` } }).importWebPush });
    const result = await sender.send(row, {});
    assert.equal(result.ok, false);
    assert.equal(result.status, status);
    assert.equal(result.gone, gone, String(status));
    assert.ok(!JSON.stringify(result).includes('secret-device-token'), 'the address is redacted');
  }
  const network = await createPushSender({ config, importWebPush: fakeWebPush({ fail: { code: 'ETIMEDOUT', message: 'timeout' } }).importWebPush }).send(row, {});
  assert.deepEqual({ ok: network.ok, status: network.status, gone: network.gone, error: network.error }, { ok: false, status: null, gone: false, error: 'ETIMEDOUT' });
});

test('sender: without the library installed it answers a clear error (never throws) and works once the library appears', async () => {
  let installed = false;
  const lib = fakeWebPush();
  const sender = createPushSender({ config, importWebPush: async () => { if (!installed) throw new Error('Cannot find package'); return lib.importWebPush(); } });
  const missing = await sender.send(row, {});
  assert.deepEqual({ ok: missing.ok, error: missing.error }, { ok: false, error: 'کتابخانهٔ web-push روی سرور نصب نیست.' });
  installed = true;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal((await sender.send(row, {})).ok, true);
  assert.equal(createPushSender({ config: { push: {} } }).configured(), false);
});

function testSendSetup({ subscriptions = [{ ...row }], settings = [{ k: 'push_enabled', v: '1' }], send = async () => ({ ok: true, status: 201, gone: false, ms: 120 }), now = { value: 1_000_000 } } = {}) {
  const log = [];
  const pool = {
    log,
    async query() { return [settings]; },
    async execute(sql, params = []) {
      log.push({ sql: sql.replace(/\s+/g, ' ').trim(), params });
      if (sql.includes('SELECT id, endpoint')) return [subscriptions.filter((item) => endpointHash(item.endpoint) === params[0])];
      return [{ affectedRows: 1 }];
    },
  };
  const sent = [];
  const sender = { send: async (...args) => { sent.push(args); return send(...args); } };
  return { pool, sent, now, testSend: createTestSend({ pool, config, sender, clock: () => now.value }) };
}
const admin = { id: 1, role: 'super_admin' };

test('test send: only the main admin, only when push is on, only to a device that is registered', async () => {
  const setup = testSendSetup();
  assert.equal((await setup.testSend({ id: 2, role: 'province_admin' }, { endpoint })).status, 403);
  assert.equal((await setup.testSend(null, { endpoint })).status, 403);
  assert.equal(setup.sent.length, 0);
  assert.equal((await testSendSetup({ settings: [] }).testSend(admin, { endpoint })).status, 409);
  assert.equal((await setup.testSend(admin, { endpoint: 'https://evil.example/x' })).status, 400);
  assert.equal((await setup.testSend(admin, {})).status, 400);
  assert.equal((await testSendSetup({ subscriptions: [] }).testSend(admin, { endpoint })).status, 404);
});

test('test send: sends the fixed Persian test message to that device and records the result', async () => {
  const setup = testSendSetup();
  const result = await setup.testSend(admin, { endpoint });
  assert.deepEqual(result, { status: 200, body: { ok: true, status: 201, gone: false, ms: 120 } });
  assert.equal(setup.sent.length, 1);
  assert.deepEqual(setup.sent[0][1], TEST_PAYLOAD);
  assert.equal(setup.sent[0][0].endpoint, endpoint);
  assert.match(setup.pool.log.at(-1).sql, /UPDATE push_subscriptions SET last_success_at = NOW\(\)/);
  assert.ok(!JSON.stringify(result).includes('secret-device-token'));

  const failing = testSendSetup({ send: async () => ({ ok: false, status: 410, gone: true, ms: 30, error: 'gone' }) });
  const failed = await failing.testSend(admin, { endpoint });
  assert.deepEqual(failed.body, { ok: false, status: 410, gone: true, ms: 30, error: 'gone' });
  assert.match(failing.pool.log.at(-1).sql, /SET last_failure_at = NOW\(\)/);
  assert.ok(!failing.pool.log.some((entry) => /disabled_at|DELETE/.test(entry.sql)), 'a test never removes or disables a subscription');
});

test('test send: at most one every ten seconds per admin', async () => {
  const setup = testSendSetup();
  assert.equal((await setup.testSend(admin, { endpoint })).status, 200);
  assert.equal((await setup.testSend(admin, { endpoint })).status, 429);
  setup.now.value += 10_001;
  assert.equal((await setup.testSend(admin, { endpoint })).status, 200);
  assert.equal(setup.sent.length, 2);
});

test('wiring: the admin route is mounted behind the admin authentication and the dependency is pinned', () => {
  const admin = readFileSync(new URL('../src/routes/admin.js', import.meta.url), 'utf8');
  assert.ok(admin.indexOf('createAuthMiddleware(pool, config), requirePasswordChanged') < admin.indexOf("router.use('/push'"));
  const packageJson = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(packageJson.dependencies['web-push'], '3.6.7', 'pinned exactly, like the other dependencies');
  for (const file of ['../src/push/sender.js', '../src/push/test-send.js', '../src/routes/push-admin.js']) {
    assert.ok(!/console\./.test(readFileSync(new URL(file, import.meta.url), 'utf8')), file);
  }
});

test('sender: Retry-After (seconds or a date) is passed on in milliseconds, capped at a minute', async () => {
  const now = 1_000_000;
  const run = async (headers) => createPushSender({ config, clock: () => now, importWebPush: fakeWebPush({ fail: { statusCode: 429, body: 'slow down', headers } }).importWebPush }).send(row, {});
  assert.equal((await run({ 'retry-after': '3' })).retryAfterMs, 3000);
  assert.equal((await run({ 'retry-after': '9999' })).retryAfterMs, 60_000);
  assert.equal((await run({ 'retry-after': new Date(now + 5000).toUTCString() })).retryAfterMs, 5000);
  assert.equal((await run({ 'retry-after': 'tomorrow-ish' })).retryAfterMs, null);
  assert.equal((await run({})).retryAfterMs, null);
});
