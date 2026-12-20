import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { PUSH_SETTING_KEYS, pushSettingsFromRows, validatePushSettingsUpdate } from '../src/lib/push-settings.js';
import { endpointHash, pushServiceOf, uaFamily, validateSubscriptionBody } from '../src/push/subscriptions.js';

const point = Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 7)]).toString('base64url');
const auth = Buffer.alloc(16, 9).toString('base64url');
const sub = (endpoint = 'https://fcm.googleapis.com/fcm/send/abc') => ({ endpoint, keys: { p256dh: point, auth } });

test('only https addresses of the real push services are accepted (SSRF guard)', () => {
  assert.equal(pushServiceOf('https://fcm.googleapis.com/fcm/send/abc'), 'fcm');
  assert.equal(pushServiceOf('https://updates.push.services.mozilla.com/wpush/v2/abc'), 'mozilla');
  assert.equal(pushServiceOf('https://web.push.apple.com/QGxyz'), 'apple');
  assert.equal(pushServiceOf('https://wns2-par02p.notify.windows.com/w/?token=abc'), 'wns');
  for (const bad of [
    'http://fcm.googleapis.com/x', 'https://evil.example.com/x', 'https://fcm.googleapis.com.evil.com/x', 'https://evilfcm.googleapis.com.attacker.io/x',
    'https://xfcm.googleapis.com/x', 'https://169.254.169.254/latest', 'https://127.0.0.1/x', 'https://localhost/x',
    'https://user:pw@fcm.googleapis.com/x', 'https://fcm.googleapis.com:8443/x', 'ftp://fcm.googleapis.com/x', 'not a url', '', null, undefined, 42,
    `https://fcm.googleapis.com/${'a'.repeat(1000)}`,
  ]) assert.equal(pushServiceOf(bad), null, String(bad));
});

test('the subscription id is a SHA-256 of the address and never the address itself', () => {
  const hash = endpointHash('https://fcm.googleapis.com/fcm/send/abc');
  assert.match(hash, /^[0-9a-f]{64}$/);
  assert.equal(hash, endpointHash('https://fcm.googleapis.com/fcm/send/abc'));
  assert.notEqual(hash, endpointHash('https://fcm.googleapis.com/fcm/send/abd'));
});

test('a new subscription needs a valid address, valid keys and a center', () => {
  const ok = validateSubscriptionBody({ subscription: sub(), city_id: 12, scope: 'all_manual', category_id: 3, tag_city_id: null });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.value, { endpoint: sub().endpoint, p256dh: point, auth, service: 'fcm', cityId: 12, scope: 'all_manual', categoryId: 3, tagCityId: null });
  const refused = (body) => validateSubscriptionBody(body).ok === false;
  assert.ok(refused(null) && refused([]) && refused({}));
  assert.ok(refused({ subscription: sub('https://evil.example/x'), city_id: 1 }));
  assert.ok(refused({ subscription: { ...sub(), keys: { p256dh: 'AAAA', auth } }, city_id: 1 }));
  assert.ok(refused({ subscription: { ...sub(), keys: { p256dh: Buffer.concat([Buffer.from([2]), Buffer.alloc(64)]).toString('base64url'), auth } }, city_id: 1 }), 'not an uncompressed P-256 point');
  assert.ok(refused({ subscription: { ...sub(), keys: { p256dh: point, auth: 'short' } }, city_id: 1 }));
  assert.ok(refused({ subscription: sub() }), 'no center');
  for (const city of ['12', 0, -1, 1.5, null, Number.MAX_SAFE_INTEGER + 2]) assert.ok(refused({ subscription: sub(), city_id: city }), String(city));
  assert.ok(refused({ subscription: sub(), city_id: 1, scope: 'everything' }));
  assert.ok(refused({ subscription: sub(), city_id: 1, category_id: '3' }));
  assert.ok(refused({ subscription: sub(), city_id: 1, tag_city_id: 0 }));
});

test('a preferences update names the device by its address and every other field is optional', () => {
  const options = { requireSubscription: false, requireCity: false };
  assert.deepEqual(validateSubscriptionBody({ endpoint: sub().endpoint, scope: 'important' }, options), { ok: true, value: { endpoint: sub().endpoint, scope: 'important' } });
  assert.deepEqual(validateSubscriptionBody({ endpoint: sub().endpoint, category_id: null }, options).value.categoryId, null);
  assert.equal(validateSubscriptionBody({ endpoint: 'https://evil.example/x' }, options).ok, false);
  assert.equal(validateSubscriptionBody({}, options).ok, false);
});

test('the user-agent is reduced to a short browser/system label', () => {
  assert.equal(uaFamily('Mozilla/5.0 (Linux; Android 14; SM-S911B) AppleWebKit/537.36 Chrome/126.0 Mobile Safari/537.36'), 'chrome/android');
  assert.equal(uaFamily('Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 Version/17.5 Mobile/15E148 Safari/604.1'), 'safari/ios');
  assert.equal(uaFamily('Mozilla/5.0 (X11; Linux x86_64; rv:127.0) Gecko/20100101 Firefox/127.0'), 'firefox/linux');
  assert.equal(uaFamily(''), 'other/other');
});

test('settings: push is off by default and a damaged row falls back to the safe default', () => {
  assert.deepEqual(pushSettingsFromRows([]), { enabled: false, trigger: 'all_public', include_automatic: true, quiet_enabled: true, quiet_start: 22, quiet_end: 7, daily_cap: 3 });
  const stored = pushSettingsFromRows([{ k: 'push_enabled', v: '1' }, { k: 'push_trigger', v: 'checked_only' }, { k: 'push_daily_cap', v: '5' }, { k: 'push_quiet_start', v: 'abc' }, { k: 'push_quiet_end', v: '99' }]);
  assert.deepEqual(stored, { enabled: true, trigger: 'checked_only', include_automatic: true, quiet_enabled: true, quiet_start: 22, quiet_end: 7, daily_cap: 5 });
  assert.equal(pushSettingsFromRows([{ k: 'push_include_automatic', v: '0' }]).include_automatic, false);
  assert.equal(pushSettingsFromRows([{ k: 'push_include_automatic', v: '1' }]).include_automatic, true);
  assert.equal(pushSettingsFromRows([{ k: 'push_trigger', v: 'everything' }]).trigger, 'all_public');
  assert.equal(PUSH_SETTING_KEYS.length, 7);
});

test('settings update is strict: unknown names, wrong types and out-of-range numbers are refused', () => {
  assert.deepEqual(validatePushSettingsUpdate({ enabled: true, daily_cap: 4, trigger: 'checked_only', include_automatic: true }), { ok: true, rows: [['push_enabled', '1'], ['push_daily_cap', '4'], ['push_trigger', 'checked_only'], ['push_include_automatic', '1']] });
  for (const body of [null, [], {}, { nope: 1 }, { enabled: 'yes' }, { daily_cap: '3' }, { daily_cap: 0 }, { daily_cap: 21 }, { quiet_start: 24 }, { quiet_end: -1 }, { trigger: 'x' }, { include_automatic: 1 }]) {
    assert.equal(validatePushSettingsUpdate(body).ok, false, JSON.stringify(body));
  }
});

test('the migration creates the three push tables with the keys the code relies on', () => {
  const sql = readFileSync(new URL('../migrations/2026120801_push_subscriptions.sql', import.meta.url), 'utf8');
  for (const table of ['push_subscriptions', 'news_push', 'push_daily_counts']) assert.match(sql, new RegExp(`CREATE TABLE IF NOT EXISTS ${table}`));
  assert.match(sql, /UNIQUE KEY uq_push_subscriptions_endpoint \(endpoint_hash\)/);
  assert.match(sql, /REFERENCES news\(id\) ON DELETE CASCADE/);
  assert.match(sql, /fk_push_subscriptions_city FOREIGN KEY \(city_id\) REFERENCES regions\(id\) ON DELETE SET NULL/);
  assert.match(sql, /fk_push_daily_counts_subscription[\s\S]*ON DELETE CASCADE/);
  // the migration runner splits on «;», so no comment line may contain one
  assert.ok(sql.split('\n').filter((line) => line.startsWith('--')).every((line) => !line.includes(';')));
});
