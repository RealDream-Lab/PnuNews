import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { buildPayload, decideNewsPush, plainText } from '../src/push/decide.js';
import { CONCURRENCY, createPushEngine, MAX_FAILURES, STALE_PENDING_MS } from '../src/push/engine.js';
import { inQuietHours, tehranDay, tehranHour } from '../src/push/schedule.js';
import { pushSettingsFromRows } from '../src/lib/push-settings.js';

const at = (iso) => new Date(iso).getTime();
const NOON = at('2026-12-09T08:30:00Z'); // 12:00 in Tehran
const NIGHT = at('2026-12-09T20:00:00Z'); // 23:30 in Tehran
const config = { push: { publicKey: 'PUB', privateKey: 'PRIV' } };
const settings = pushSettingsFromRows([{ k: 'push_trigger', v: 'important_or_checked' }]);

const newsRow = (extra = {}) => ({
  id: 5, title: 'نشست شورای دانشگاه', summary: 'خلاصهٔ <b>خبر</b> &amp; بیشتر', status: 'published', audience: 'public', deleted_at: null, expires_at: null,
  published_at: new Date(NOON - 60_000), is_pinned: 1, push_requested: 0, category_id: 3, source_url: null, source_hash: null, ...extra,
});

test('schedule: the Tehran hour and day, and quiet hours that cross midnight', () => {
  assert.equal(tehranHour(NOON), 12);
  assert.equal(tehranHour(NIGHT), 23);
  assert.equal(tehranDay(at('2026-12-09T21:00:00Z')), '2026-12-10', '00:30 in Tehran is already the next day');
  const quiet = (ms, extra = {}) => inQuietHours(ms, { ...settings, quiet_enabled: true, ...extra });
  assert.equal(quiet(NIGHT), true);
  assert.equal(quiet(at('2026-12-09T03:00:00Z')), true, '06:30');
  assert.equal(quiet(at('2026-12-09T04:00:00Z')), false, '07:30');
  assert.equal(quiet(NOON), false);
  assert.equal(quiet(NIGHT, { quiet_enabled: false }), false);
  assert.equal(quiet(NIGHT, { quiet_start: 5, quiet_end: 5 }), false, 'equal hours: no window');
  assert.equal(quiet(NOON, { quiet_start: 9, quiet_end: 14 }), true, 'a window inside one day');
});

test('decide: only a public, manual, current news that is important or ticked is announced', () => {
  const decide = (extra, setting = settings, now = NOON) => decideNewsPush(newsRow(extra), setting, now);
  assert.deepEqual(decide({}), { push: true, important: true });
  assert.deepEqual(decide({ is_pinned: 0, push_requested: 1 }), { push: true, important: false });
  assert.equal(decide({ is_pinned: 0 }).reason, 'not selected');
  assert.equal(decide({ is_pinned: 1, push_requested: 0 }, { ...settings, trigger: 'checked_only' }).reason, 'not selected');
  assert.equal(decide({ is_pinned: 0, push_requested: 1 }, { ...settings, trigger: 'checked_only' }).push, true);
  assert.equal(decide({ audience: 'staff' }).reason, 'not public');
  assert.equal(decide({ source_url: 'https://pnu.ac.ir/x' }, { ...settings, include_automatic: false }).reason, 'automatic');
  assert.equal(decide({ source_hash: 'abc' }, { ...settings, include_automatic: false }).reason, 'automatic');
  assert.equal(decide({ status: 'draft' }).reason, 'not published');
  assert.equal(decide({ status: 'scheduled' }).reason, 'not published');
  assert.equal(decide({ deleted_at: new Date(NOON) }).reason, 'deleted');
  assert.equal(decide({ expires_at: new Date(NOON - 1) }).reason, 'expired');
  assert.equal(decide({ published_at: new Date(NOON + 60_000) }).reason, 'not due');
  assert.equal(decide({ published_at: new Date(NOON - 25 * 3_600_000) }).reason, 'old');
  assert.equal(decideNewsPush(null, settings, NOON).push, false);
});

test('decide: portal imports have their own default-on switch and bypass manual-news selection', () => {
  const everything = pushSettingsFromRows([]);
  assert.equal(everything.trigger, 'all_public');
  assert.deepEqual(decideNewsPush(newsRow({ is_pinned: 0, push_requested: 0 }), everything, NOON), { push: true, important: false });
  assert.deepEqual(decideNewsPush(newsRow({ is_pinned: 1 }), everything, NOON), { push: true, important: true });
  // the safe rules still hold under «everything»
  assert.equal(decideNewsPush(newsRow({ is_pinned: 0, audience: 'staff' }), everything, NOON).reason, 'not public');
  assert.equal(decideNewsPush(newsRow({ is_pinned: 0, status: 'draft' }), everything, NOON).reason, 'not published');
  assert.equal(decideNewsPush(newsRow({ is_pinned: 0, published_at: new Date(NOON - 25 * 3_600_000) }), everything, NOON).reason, 'old');
  const imported = newsRow({ is_pinned: 0, source_hash: 'abc' });
  assert.equal(everything.include_automatic, true, 'missing setting defaults to enabled');
  assert.deepEqual(decideNewsPush(imported, everything, NOON), { push: true, important: false });
  assert.deepEqual(decideNewsPush(imported, pushSettingsFromRows([{ k: 'push_include_automatic', v: '1' }, { k: 'push_trigger', v: 'checked_only' }]), NOON), { push: true, important: false });
  assert.equal(decideNewsPush(imported, pushSettingsFromRows([{ k: 'push_include_automatic', v: '0' }]), NOON).reason, 'automatic', 'the portal switch can still disable imports');
});

test('payload: plain, short, in Persian, and never any markup', () => {
  assert.equal(plainText('<p>سلام &amp; <b>خوش</b>&nbsp;آمدید</p>\n\u0000', 50), 'سلام & خوش آمدید');
  const payload = buildPayload(newsRow({ title: `<i>${'ب'.repeat(200)}</i>`, summary: 'ج'.repeat(400) }), NOON);
  assert.equal(payload.title.length, 90);
  assert.equal(payload.body.length, 140);
  assert.deepEqual(Object.keys(payload).sort(), ['body', 'newsId', 'sentAt', 'title']);
  assert.equal(buildPayload(newsRow({ title: '  ', summary: '' }), NOON).title, 'خبر تازهٔ پیام‌نور');
});

// ---- the engine, with an in-memory store, a scripted sender and a settings table ----
function setup({ settingRows = [{ k: 'push_enabled', v: '1' }, { k: 'push_trigger', v: 'important_or_checked' }], news = newsRow(), devices = [], now = NOON, push = config.push, send } = {}) {
  const clock = { now };
  const state = { rows: new Map(), news: new Map([[news.id, news]]), devices: devices.map((d) => ({ endpoint: `https://fcm.googleapis.com/fcm/send/${d.id}`, p256dh: 'p', auth: 'a', ...d })), recorded: [], audits: [], sends: [], sleeps: [], cleaned: 0, interrupted: 0 };
  const sendHistory = new Map();
  let inFlight = 0;
  state.maxInFlight = 0;
  const store = {
    loadNews: async (id) => state.news.get(id) ?? null,
    insertPending: async (id) => { if (state.rows.has(id)) return false; state.rows.set(id, { state: 'pending', createdMs: clock.now }); return true; },
    listPending: async (limit) => [...state.rows].filter(([, row]) => row.state === 'pending').slice(0, limit).map(([newsId, row]) => ({ newsId, createdMs: row.createdMs })),
    claim: async (id) => { const row = state.rows.get(id); if (row?.state !== 'pending') return false; row.state = 'sending'; return true; },
    finish: async (id, result) => { Object.assign(state.rows.get(id), result); },
    closeInterrupted: async () => { state.interrupted += 1; return 0; },
    nextSubscribers: async (news_, { afterId }) => state.devices.filter((d) => d.id > afterId && !d.disabled).slice(0, 4),
    recordBatch: async (batch) => { state.recorded.push(batch); },
    audit: async (id, meta) => { state.audits.push({ id, meta }); },
    cleanup: async () => { state.cleaned += 1; },
  };
  const sender = { send: async (device, payload, options) => {
    inFlight += 1; state.maxInFlight = Math.max(state.maxInFlight, inFlight);
    await new Promise((resolve) => setImmediate(resolve));
    const attempt = (sendHistory.get(device.id) ?? 0) + 1;
    sendHistory.set(device.id, attempt);
    state.sends.push({ id: device.id, attempt, payload, options });
    inFlight -= 1;
    return send ? send(device, attempt) : { ok: true, status: 201, gone: false };
  } };
  const pool = { query: async () => [settingRows] };
  const events = new EventEmitter();
  const engine = createPushEngine({ pool, config: { push }, sender, store, events, clock: () => clock.now, sleep: async (ms) => { state.sleeps.push(ms); }, log: { error: (line) => state.errors?.push(line) } });
  state.errors = [];
  return { engine, state, clock, events };
}
const devices = (count, extra = {}) => Array.from({ length: count }, (_, index) => ({ id: index + 1, scope: 'important', ...extra }));

test('engine: queues a qualifying news once, and writes nothing while push is off, unconfigured or for a news that does not qualify', async () => {
  const on = setup();
  assert.equal(await on.engine.onPublished(5), true);
  assert.equal(await on.engine.onPublished(5), false, 'a news is queued at most once');
  assert.equal(on.state.rows.size, 1);
  assert.equal(await setup({ settingRows: [] }).engine.onPublished(5), false);
  assert.equal(await setup({ push: { publicKey: '', privateKey: '' } }).engine.onPublished(5), false);
  assert.equal(await setup({ news: newsRow({ audience: 'staff' }) }).engine.onPublished(5), false);
  assert.equal(await setup({ news: newsRow({ source_hash: 'x' }) }).engine.onPublished(5), true, 'portal news queues with the default setting');
  assert.equal(await setup({ settingRows: [{ k: 'push_enabled', v: '1' }, { k: 'push_include_automatic', v: '0' }], news: newsRow({ source_hash: 'x' }) }).engine.onPublished(5), false, 'the portal switch remains an explicit opt-out');
  assert.equal(await setup({ news: newsRow({ is_pinned: 0 }) }).engine.onPublished(5), false);
  assert.equal(await setup().engine.onPublished(999), false, 'unknown news');
});

test('engine: sends to every matching device in batches, records the outcome and an audit entry, and never repeats', async () => {
  const run = setup({ devices: devices(9) });
  await run.engine.onPublished(5);
  assert.deepEqual(await run.engine.tick(), [5]);
  assert.equal(run.state.sends.length, 9);
  assert.deepEqual(run.state.sends.map((s) => s.id), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.equal(run.state.recorded.length, 3, 'batches of at most four with this fake store');
  assert.deepEqual(run.state.recorded.flatMap((batch) => batch.delivered), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.ok(run.state.recorded.every((batch) => batch.maxFailures === MAX_FAILURES && batch.day === '2026-12-09'));
  assert.deepEqual(run.state.rows.get(5), { state: 'sent', createdMs: NOON, recipients: 9, delivered: 9, gone: 0, failed: 0 });
  assert.equal(run.state.audits.length, 1);
  assert.deepEqual({ ...run.state.audits[0].meta, ms: 0 }, { recipients: 9, delivered: 9, gone: 0, failed: 0, ms: 0 });
  const { payload, options } = run.state.sends[0];
  assert.deepEqual({ title: payload.title, body: payload.body, newsId: payload.newsId }, { title: 'نشست شورای دانشگاه', body: 'خلاصهٔ خبر & بیشتر', newsId: 5 });
  assert.deepEqual(options, { ttl: 21600, urgency: 'high', topic: 'news-5' });
  assert.deepEqual(await run.engine.tick(), [], 'a second pass finds nothing to do');
  assert.equal(run.state.sends.length, 9);
});

test('engine: every device that turned notifications on gets the news, whatever kind of news it was subscribed with', async () => {
  const run = setup({ news: newsRow({ is_pinned: 0, push_requested: 1 }), devices: [{ id: 1, scope: 'important' }, { id: 2, scope: 'all_manual' }] });
  await run.engine.onPublished(5);
  await run.engine.tick();
  assert.deepEqual(run.state.sends.map((s) => s.id), [1, 2]);
  assert.deepEqual(run.state.sends[0].options, { ttl: 3600, urgency: 'normal', topic: 'news-5' });
});

test('engine: with the default policy an ordinary news is announced too, and the devices are asked without any kind-of-news filter', async () => {
  const run = setup({ settingRows: [{ k: 'push_enabled', v: '1' }], news: newsRow({ is_pinned: 0 }), devices: devices(3) });
  assert.equal(await run.engine.onPublished(5), true);
  await run.engine.tick();
  assert.deepEqual(run.state.sends.map((s) => s.id), [1, 2, 3]);
  const store = readFileSync(new URL('../src/push/store.js', import.meta.url), 'utf8');
  assert.ok(!/s\.scope/.test(store) && !/important/.test(store.slice(store.indexOf('async nextSubscribers'), store.indexOf('async recordBatch'))), 'the audience query no longer looks at a kind of news');
});

test('engine: dead devices are reported for removal, other failures are counted, and 429/5xx/network are retried but 4xx are not', async () => {
  const outcomes = {
    1: () => ({ ok: true, status: 201, gone: false }),
    2: () => ({ ok: false, status: 410, gone: true }),
    3: () => ({ ok: false, status: 403, gone: false }),
    4: (attempt) => (attempt < 3 ? { ok: false, status: 429, gone: false, retryAfterMs: 2500 } : { ok: true, status: 201, gone: false }),
    5: () => ({ ok: false, status: 503, gone: false }),
    6: (attempt) => (attempt === 1 ? { ok: false, status: null, gone: false } : { ok: true, status: 201, gone: false }),
  };
  const run = setup({ devices: devices(6), send: (device, attempt) => outcomes[device.id](attempt) });
  await run.engine.onPublished(5);
  await run.engine.tick();
  const attempts = (id) => run.state.sends.filter((s) => s.id === id).length;
  assert.deepEqual([1, 2, 3, 4, 5, 6].map(attempts), [1, 1, 1, 3, 3, 2]);
  assert.deepEqual(run.state.recorded.flatMap((b) => b.delivered).sort(), [1, 4, 6]);
  assert.deepEqual(run.state.recorded.flatMap((b) => b.gone), [2]);
  assert.deepEqual(run.state.recorded.flatMap((b) => b.failed).sort(), [3, 5]);
  assert.ok(run.state.sleeps.includes(2500), 'Retry-After is honored');
  assert.ok(run.state.sleeps.every((ms) => ms <= 10_000), 'and capped');
  assert.deepEqual(run.state.rows.get(5), { state: 'sent', createdMs: NOON, recipients: 6, delivered: 3, gone: 1, failed: 2 });
});

test('engine: at most ten sends at the same time', async () => {
  const run = setup({ devices: devices(40) });
  run.state.devices.forEach((d) => { d.scope = 'important'; });
  await run.engine.onPublished(5);
  await run.engine.tick();
  assert.equal(run.state.sends.length, 40);
  assert.ok(run.state.maxInFlight <= CONCURRENCY && run.state.maxInFlight >= 2, String(run.state.maxInFlight));
});

test('engine: at night the news waits and goes out when the quiet hours end; one that waited too long is dropped', async () => {
  const run = setup({ devices: devices(2), now: NIGHT });
  await run.engine.onPublished(5);
  assert.deepEqual(await run.engine.tick(), [], 'quiet: nothing is sent');
  assert.equal(run.state.rows.get(5).state, 'pending');
  run.clock.now = at('2026-12-10T04:00:00Z'); // 07:30 the next morning, 7.5 hours later
  run.state.news.get(5).published_at = new Date(NIGHT - 60_000);
  // published 8.5 hours ago is still within a day, so it is current
  assert.deepEqual(await run.engine.tick(), [5]);
  assert.equal(run.state.sends.length, 2);

  const stale = setup({ devices: devices(2), now: NIGHT });
  await stale.engine.onPublished(5);
  stale.clock.now = NIGHT + STALE_PENDING_MS + 60_000;
  assert.deepEqual(await stale.engine.tick(), [5]);
  assert.equal(stale.state.rows.get(5).state, 'skipped');
  assert.equal(stale.state.rows.get(5).reason, 'stale');
  assert.equal(stale.state.sends.length, 0);
});

test('engine: turning push off stops everything, before sending and in the middle of a long list', async () => {
  const before = setup({ devices: devices(3) });
  await before.engine.onPublished(5);
  before.state.disable = true;
  const rows = [];
  const offEngine = createPushEngine({ pool: { query: async () => [rows] }, config, sender: { send: async () => assert.fail('must not send') }, store: { listPending: async () => [{ newsId: 5, createdMs: NOON }], claim: async () => true, cleanup: async () => {}, finish: async (id, result) => { before.state.final = result; } }, events: new EventEmitter(), clock: () => NOON, sleep: async () => {} });
  await offEngine.tick();
  assert.deepEqual({ state: before.state.final.state, reason: before.state.final.reason }, { state: 'skipped', reason: 'disabled' });

  // switched off while the second batch is being sent
  const middle = setup({ devices: devices(10) });
  await middle.engine.onPublished(5);
  let reads = 0;
  const settingRows = [{ k: 'push_enabled', v: '1' }];
  const engine = createPushEngine({
    pool: { query: async () => { reads += 1; return [reads > 3 ? [] : settingRows]; } }, config,
    sender: { send: async () => ({ ok: true, status: 201, gone: false }) },
    store: { cleanup: async () => {}, loadNews: async () => newsRow(), listPending: async () => [{ newsId: 5, createdMs: NOON }], claim: async () => true,
      nextSubscribers: async (n, { afterId }) => (afterId >= 8 ? [] : [1, 2, 3, 4].map((i) => ({ id: afterId + i, endpoint: 'https://fcm.googleapis.com/x', p256dh: 'p', auth: 'a' }))),
      recordBatch: async () => {}, finish: async (id, result) => { middle.state.final = result; }, audit: async () => {} },
    events: new EventEmitter(), clock: () => NOON, sleep: async () => {},
  });
  await engine.tick();
  assert.equal(middle.state.final.reason, 'stopped');
  assert.ok(middle.state.final.recipients < 12);
});

test('engine: a news that was unpublished, made internal or deleted after being queued is skipped, not sent', async () => {
  for (const [change, reason] of [[{ status: 'draft' }, 'not published'], [{ audience: 'staff' }, 'not public'], [{ deleted_at: new Date(NOON) }, 'deleted'], [{ is_pinned: 0 }, 'not selected']]) {
    const run = setup({ devices: devices(3) });
    await run.engine.onPublished(5);
    Object.assign(run.state.news.get(5), change);
    await run.engine.tick();
    assert.equal(run.state.rows.get(5).state, 'skipped');
    assert.equal(run.state.rows.get(5).reason, reason);
    assert.equal(run.state.sends.length, 0);
  }
});

test('engine: a failure while sending ends the news as sent (never repeated) and is logged without any address', async () => {
  const run = setup({ devices: devices(6) });
  const original = run.state;
  await run.engine.onPublished(5);
  let calls = 0;
  const failing = createPushEngine({
    pool: { query: async () => [[{ k: 'push_enabled', v: '1' }]] }, config,
    sender: { send: async () => ({ ok: true, status: 201, gone: false }) },
    store: { cleanup: async () => {}, loadNews: async () => newsRow(), listPending: async () => [{ newsId: 5, createdMs: NOON }], claim: async () => true,
      nextSubscribers: async () => { calls += 1; if (calls === 2) throw new Error('lost connection https://fcm.googleapis.com/fcm/send/abcdefghijklmnopqrstuvwxyz0123456789'); return [{ id: calls, endpoint: 'https://fcm.googleapis.com/x', p256dh: 'p', auth: 'a' }]; },
      recordBatch: async () => {}, finish: async (id, result) => { original.final = result; }, audit: async (id, meta) => { original.finalAudit = meta; } },
    events: new EventEmitter(), clock: () => NOON, sleep: async () => {}, log: { error: (line) => original.errors.push(line) },
  });
  await failing.tick();
  assert.equal(original.final.state, 'sent');
  assert.equal(original.final.reason, 'error');
  assert.equal(original.final.recipients, 1);
  assert.equal(original.finalAudit.error, true);
  assert.ok(original.errors[0].includes('[token]') && !original.errors[0].includes('abcdefghijklmnop'));
});

test('engine: start recovers interrupted news and listens for published news; a published news is sent right away; stop detaches', async () => {
  const run = setup({ devices: devices(2) });
  await run.engine.start();
  assert.equal(run.state.interrupted, 1);
  assert.equal(run.events.listenerCount('news.published'), 1);
  run.events.emit('news.published', { id: 5 });
  for (let i = 0; i < 50 && run.state.sends.length < 2; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(run.state.sends.length, 2);
  assert.equal(run.state.rows.get(5).state, 'sent');
  assert.ok(run.state.cleaned >= 1, 'housekeeping runs');
  run.engine.stop();
  assert.equal(run.events.listenerCount('news.published'), 0);
});

test('wiring: the engine is started with the server and stopped with it, and the store keeps the safe SQL rules', () => {
  const server = readFileSync(new URL('../server.js', import.meta.url), 'utf8');
  assert.match(server, /const pushEngine = createPushEngine\(\{ pool, config, sender: createPushSender\(\{ config \}\) \}\);\nawait pushEngine\.start\(\);/);
  assert.match(server, /pushEngine\.stop\(\);/);
  const store = readFileSync(new URL('../src/push/store.js', import.meta.url), 'utf8');
  assert.match(store, /INSERT IGNORE INTO news_push/);
  assert.match(store, /s\.disabled_at IS NULL/);
  assert.match(store, /target\.region_id IN \(s\.city_id, city\.parent_id, province\.parent_id\)/);
  assert.match(store, /COALESCE\(today\.sent, 0\) < \?/);
  assert.match(store, /city\.visibility_override <> 'hide'/);
  assert.match(store, /ON DUPLICATE KEY UPDATE sent = sent \+ 1/);
  assert.match(store, /DELETE FROM push_subscriptions WHERE id IN \(\?\)/);
  assert.ok(!/console\./.test(store));
  const migration = readFileSync(new URL('../migrations/2026120901_news_push_requested.sql', import.meta.url), 'utf8');
  assert.match(migration, /ADD COLUMN IF NOT EXISTS push_requested TINYINT\(1\) NOT NULL DEFAULT 0/);
  const portalMigration = readFileSync(new URL('../migrations/2026121701_portal_push_default.sql', import.meta.url), 'utf8');
  assert.match(portalMigration, /push_include_automatic', '1'/);
});
