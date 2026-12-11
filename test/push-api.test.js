import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { getPushConfig, pushIsAvailable, subscribe, unsubscribe, updatePreferences } from '../src/push/api.js';
import { endpointHash } from '../src/push/subscriptions.js';

const point = Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 7)]).toString('base64url');
const auth = Buffer.alloc(16, 9).toString('base64url');
const endpoint = 'https://fcm.googleapis.com/fcm/send/device-one';
const body = (extra = {}) => ({ subscription: { endpoint, keys: { p256dh: point, auth } }, city_id: 100, ...extra });
const config = { push: { publicKey: 'PUBLIC', privateKey: 'PRIVATE' } };

// A tiny in-memory stand-in for the tables the push API touches. Cities 100/101 are in province 10, city 110 in province 11, 120 is hidden.
function fakePool({ settings = { push_enabled: '1' }, subscriptions = [] } = {}) {
  const rows = subscriptions.map((row) => ({ ...row }));
  const regions = [{ id: 100, parent_id: 10, hidden: false }, { id: 101, parent_id: 10, hidden: false }, { id: 110, parent_id: 11, hidden: false }, { id: 120, parent_id: 10, hidden: true }];
  const pool = {
    rows,
    log: [],
    async query(sql) {
      assert.match(sql, /FROM settings/);
      return [Object.entries(settings).map(([k, v]) => ({ k, v }))];
    },
    async execute(sql, params = []) {
      const text = sql.replace(/\s+/g, ' ').trim();
      pool.log.push({ sql: text, params });
      if (text.startsWith("SELECT id, parent_id FROM regions")) return [regions.filter((r) => r.id === params[0] && !r.hidden).map(({ id, parent_id }) => ({ id, parent_id }))];
      if (text.startsWith("SELECT id FROM regions")) return [regions.filter((r) => r.id === params[0] && r.parent_id === params[1] && !r.hidden).map(({ id }) => ({ id }))];
      if (text.startsWith('SELECT id FROM categories')) return [params[0] === 3 ? [{ id: 3 }] : []];
      if (text.startsWith('SELECT id FROM push_subscriptions')) return [rows.filter((r) => r.endpoint_hash === params[0]).map(({ id }) => ({ id }))];
      if (text.startsWith('SELECT id, city_id')) return [rows.filter((r) => r.endpoint_hash === params[0])];
      if (text.startsWith('SELECT COUNT(*)')) return [[{ total: rows.length + (pool.extraCount ?? 0) }]];
      if (text.startsWith('INSERT INTO push_subscriptions')) {
        const [endpoint_hash, ep, p256dh, authKey, city_id, scope, category_id, tag_city_id, service, ua_family] = params;
        const existing = rows.find((r) => r.endpoint_hash === endpoint_hash);
        const record = { id: existing?.id ?? rows.length + 1, endpoint_hash, endpoint: ep, p256dh, auth: authKey, city_id, scope, category_id, tag_city_id, service, ua_family };
        if (existing) Object.assign(existing, record); else rows.push(record);
        return [{ affectedRows: 1 }];
      }
      if (text.startsWith('UPDATE push_subscriptions SET')) {
        const row = rows.find((r) => r.id === params.at(-1));
        const names = text.match(/SET (.*) WHERE/)[1].split(', ').map((part) => part.replace(' = ?', ''));
        names.forEach((name, index) => { row[name] = params[index]; });
        return [{ affectedRows: 1 }];
      }
      if (text.startsWith('DELETE FROM push_subscriptions')) {
        const before = rows.length;
        for (let i = rows.length - 1; i >= 0; i -= 1) if (rows[i].endpoint_hash === params[0]) rows.splice(i, 1);
        return [{ affectedRows: before - rows.length }];
      }
      throw new Error(`unexpected SQL: ${text}`);
    },
  };
  return pool;
}

test('config: push is off by default and never reveals a key while off', async () => {
  const off = await getPushConfig({ pool: fakePool({ settings: {} }), config });
  assert.deepEqual(off, { status: 200, body: { enabled: false } });
  const noKeys = await getPushConfig({ pool: fakePool(), config: { push: { publicKey: '', privateKey: '' } } });
  assert.deepEqual(noKeys.body, { enabled: false });
  const on = await getPushConfig({ pool: fakePool(), config });
  assert.deepEqual(on, { status: 200, body: { enabled: true, publicKey: 'PUBLIC' } });
  assert.ok(!JSON.stringify(on).includes('PRIVATE'));
  assert.equal(pushIsAvailable(config, { enabled: true }), true);
  assert.equal(pushIsAvailable({}, { enabled: true }), false);
});

test('subscribe: refused while push is off or without keys, and nothing is stored', async () => {
  const pool = fakePool({ settings: {} });
  assert.equal((await subscribe({ pool, config }, body())).status, 409);
  assert.equal((await subscribe({ pool: fakePool(), config: { push: {} } }, body())).status, 409);
  assert.equal(pool.rows.length, 0);
});

test('subscribe: stores the device once, answers without the address, and a second call updates the same row', async () => {
  const pool = fakePool();
  const first = await subscribe({ pool, config, userAgent: 'Mozilla/5.0 (Linux; Android 14) Chrome/126.0 Mobile Safari/537.36' }, body());
  assert.deepEqual(first, { status: 200, body: { ok: true, scope: 'all_manual', city_id: 100 } });
  assert.ok(!JSON.stringify(first).includes('device-one'));
  assert.equal(pool.rows.length, 1);
  assert.deepEqual({ ...pool.rows[0], id: undefined }, {
    id: undefined, endpoint_hash: endpointHash(endpoint), endpoint, p256dh: point, auth, city_id: 100, scope: 'all_manual', category_id: null, tag_city_id: null, service: 'fcm', ua_family: 'chrome/android',
  });
  const second = await subscribe({ pool, config }, body({ city_id: 101, scope: 'all_manual', category_id: 3, tag_city_id: 100 }));
  assert.equal(second.status, 200);
  assert.equal(pool.rows.length, 1);
  assert.equal(pool.rows[0].city_id, 101);
  assert.equal(pool.rows[0].scope, 'all_manual');
  assert.equal(pool.rows[0].tag_city_id, 100);
  assert.match(pool.log.find((entry) => entry.sql.startsWith('INSERT INTO push_subscriptions')).sql, /disabled_at = NULL, failure_count = 0/, 're-subscribing revives a disabled device');
});

test('subscribe: bad input is refused before the database is touched', async () => {
  const pool = fakePool();
  const cases = [
    [body({ subscription: { endpoint: 'https://evil.example/x', keys: { p256dh: point, auth } } }), 400],
    [{ city_id: 100 }, 400],
    [body({ city_id: 999 }), 400], // unknown city
    [body({ city_id: 120 }), 400], // hidden city
    [body({ category_id: 99 }), 400], // unknown category
    [body({ tag_city_id: 110 }), 400], // a city of another province
    [body({ tag_city_id: 120 }), 400],
  ];
  for (const [input, status] of cases) assert.equal((await subscribe({ pool, config }, input)).status, status, JSON.stringify(input).slice(0, 80));
  assert.equal(pool.rows.length, 0);
  assert.ok(!pool.log.some((entry) => entry.sql.startsWith('INSERT')));
});

test('subscribe: a full table refuses new devices but still updates a known one', async () => {
  const pool = fakePool();
  await subscribe({ pool, config }, body());
  pool.extraCount = 200_000;
  const other = body({ subscription: { endpoint: 'https://fcm.googleapis.com/fcm/send/device-two', keys: { p256dh: point, auth } } });
  assert.equal((await subscribe({ pool, config }, other)).status, 503);
  assert.equal((await subscribe({ pool, config }, body({ scope: 'all_manual' }))).status, 200);
});

test('preferences: only what was sent changes; moving to another province drops the old city tag', async () => {
  const pool = fakePool();
  await subscribe({ pool, config }, body({ tag_city_id: 101, category_id: 3 }));
  assert.deepEqual(await updatePreferences({ pool }, { endpoint, scope: 'all_manual' }), { status: 200, body: { ok: true } });
  assert.equal(pool.rows[0].scope, 'all_manual');
  assert.equal(pool.rows[0].tag_city_id, 101);
  assert.equal(pool.rows[0].category_id, 3);

  assert.equal((await updatePreferences({ pool }, { endpoint, city_id: 110 })).status, 200);
  assert.equal(pool.rows[0].city_id, 110);
  assert.equal(pool.rows[0].tag_city_id, null, 'the tag city of the old province is dropped');
  assert.equal(pool.rows[0].category_id, 3);

  assert.equal((await updatePreferences({ pool }, { endpoint, category_id: null })).status, 200);
  assert.equal(pool.rows[0].category_id, null);
  assert.equal((await updatePreferences({ pool }, { endpoint, tag_city_id: 100 })).status, 400, 'a city of another province than the center');
  assert.equal((await updatePreferences({ pool }, { endpoint, city_id: 100, tag_city_id: 101 })).status, 200);
  assert.deepEqual([pool.rows[0].city_id, pool.rows[0].tag_city_id], [100, 101]);
});

test('preferences and unsubscribe: unknown device, bad address, and unsubscribe is idempotent', async () => {
  const pool = fakePool();
  assert.equal((await updatePreferences({ pool }, { endpoint, scope: 'important' })).status, 404);
  assert.equal((await updatePreferences({ pool }, { endpoint: 'https://evil.example/x' })).status, 400);
  assert.equal((await unsubscribe({ pool }, { endpoint: 'https://evil.example/x' })).status, 400);
  await subscribe({ pool, config }, body());
  assert.equal((await unsubscribe({ pool }, { endpoint })).status, 200);
  assert.equal(pool.rows.length, 0);
  assert.equal((await unsubscribe({ pool }, { endpoint })).status, 200);
});

test('the router is mounted before the public router and carries per-address limits', () => {
  const app = readFileSync(new URL('../src/app.js', import.meta.url), 'utf8');
  assert.ok(app.indexOf("app.use('/api/public/push'") > -1 && app.indexOf("app.use('/api/public/push'") < app.indexOf('app.use(createPublicRouter('));
  const router = readFileSync(new URL('../src/routes/push.js', import.meta.url), 'utf8');
  assert.match(router, /router\.get\('\/config', readLimit/);
  assert.match(router, /router\.post\('\/subscribe', subscribeLimit/);
  assert.match(router, /router\.patch\('\/preferences', changeLimit/);
  assert.match(router, /router\.post\('\/unsubscribe', changeLimit/);
  assert.match(router, /Cache-Control', 'no-store'/);
});

test('push code never logs an address or a key', () => {
  for (const file of ['../src/push/api.js', '../src/push/subscriptions.js', '../src/routes/push.js', '../src/lib/push-settings.js']) {
    assert.ok(!/console\./.test(readFileSync(new URL(file, import.meta.url), 'utf8')), file);
  }
});
