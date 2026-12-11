import { endpointHash, MAX_SUBSCRIPTIONS, uaFamily, validateSubscriptionBody } from './subscriptions.js';
import { loadPushSettings } from '../lib/push-settings.js';

// The logic of the public push endpoints, free of express so it can be tested with a fake pool.
// Every function answers { status, body }; src/routes/push.js only wires them to the router.
const UNAVAILABLE = { status: 409, body: { error: 'اعلان فعلاً فعال نیست.' } };
const NOT_FOUND = { status: 404, body: { error: 'این دستگاه اعلان فعال ندارد.' } };

export function pushIsAvailable(config, settings) {
  return Boolean(config?.push?.publicKey && config.push.privateKey && settings.enabled);
}

export async function getPushConfig({ pool, config }) {
  const settings = await loadPushSettings(pool);
  const enabled = pushIsAvailable(config, settings);
  return { status: 200, body: enabled ? { enabled: true, publicKey: config.push.publicKey } : { enabled: false } };
}

// The chosen center must be a real visible city; a category must be active; a city tag must be a city of the same province.
async function checkChoices(pool, { cityId, categoryId, tagCityId }) {
  const [cities] = await pool.execute(
    `SELECT id, parent_id FROM regions WHERE id = ? AND type = 'city' AND visibility_override <> 'hide' LIMIT 1`,
    [cityId],
  );
  if (!cities.length) return 'مرکز انتخاب‌شده معتبر نیست.';
  if (categoryId) {
    const [categories] = await pool.execute('SELECT id FROM categories WHERE id = ? AND is_active = 1 LIMIT 1', [categoryId]);
    if (!categories.length) return 'دسته‌بندی انتخاب‌شده معتبر نیست.';
  }
  if (tagCityId) {
    const [tags] = await pool.execute(
      `SELECT id FROM regions WHERE id = ? AND type = 'city' AND parent_id = ? AND visibility_override <> 'hide' LIMIT 1`,
      [tagCityId, cities[0].parent_id],
    );
    if (!tags.length) return 'شهر انتخاب‌شده معتبر نیست.';
  }
  return null;
}

export async function subscribe({ pool, config, userAgent = '' }, body) {
  const settings = await loadPushSettings(pool);
  if (!pushIsAvailable(config, settings)) return UNAVAILABLE;
  const parsed = validateSubscriptionBody(body);
  if (!parsed.ok) return { status: 400, body: { error: parsed.error } };
  const input = parsed.value;
  const problem = await checkChoices(pool, input);
  if (problem) return { status: 400, body: { error: problem } };

  const hash = endpointHash(input.endpoint);
  const [existing] = await pool.execute('SELECT id FROM push_subscriptions WHERE endpoint_hash = ? LIMIT 1', [hash]);
  if (!existing.length) {
    const [[{ total }]] = await pool.execute('SELECT COUNT(*) AS total FROM push_subscriptions');
    if (Number(total) >= MAX_SUBSCRIPTIONS) return { status: 503, body: { error: 'ظرفیت اعلان پر است؛ کمی بعد دوباره تلاش کنید.' } };
  }
  // The reader no longer chooses a kind of news (every announced news goes to every device); the column stays for older clients.
  const scope = input.scope ?? 'all_manual';
  await pool.execute(
    `INSERT INTO push_subscriptions (endpoint_hash, endpoint, p256dh, auth, city_id, scope, category_id, tag_city_id, service, ua_family)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE p256dh = VALUES(p256dh), auth = VALUES(auth), city_id = VALUES(city_id), scope = VALUES(scope),
       category_id = VALUES(category_id), tag_city_id = VALUES(tag_city_id), service = VALUES(service), ua_family = VALUES(ua_family),
       disabled_at = NULL, failure_count = 0`,
    [hash, input.endpoint, input.p256dh, input.auth, input.cityId, scope, input.categoryId ?? null, input.tagCityId ?? null, input.service, uaFamily(userAgent)],
  );
  return { status: 200, body: { ok: true, scope, city_id: input.cityId } };
}

// The reader changed the center, the kind of news or a filter: only the fields that were sent change; `null` clears a filter.
export async function updatePreferences({ pool }, body) {
  const parsed = validateSubscriptionBody(body, { requireSubscription: false, requireCity: false });
  if (!parsed.ok) return { status: 400, body: { error: parsed.error } };
  const input = parsed.value;
  const [rows] = await pool.execute('SELECT id, city_id, category_id, tag_city_id FROM push_subscriptions WHERE endpoint_hash = ? LIMIT 1', [endpointHash(input.endpoint)]);
  if (!rows.length) return NOT_FOUND;
  const current = rows[0];

  const next = {
    cityId: input.cityId ?? current.city_id,
    categoryId: 'categoryId' in input ? input.categoryId : current.category_id,
    tagCityId: 'tagCityId' in input ? input.tagCityId : current.tag_city_id,
  };
  // A different center may belong to another province: the old city tag no longer fits and is dropped, unless a new one was sent.
  if (input.cityId && input.cityId !== Number(current.city_id) && !('tagCityId' in input)) next.tagCityId = null;
  const problem = await checkChoices(pool, next);
  if (problem) return { status: 400, body: { error: problem } };

  const sets = ['city_id = ?', 'category_id = ?', 'tag_city_id = ?'];
  const values = [next.cityId, next.categoryId ?? null, next.tagCityId ?? null];
  if (input.scope) { sets.push('scope = ?'); values.push(input.scope); }
  await pool.execute(`UPDATE push_subscriptions SET ${sets.join(', ')} WHERE id = ?`, [...values, current.id]);
  return { status: 200, body: { ok: true } };
}

// Always answers ok: a device that is already gone is the state the reader asked for.
export async function unsubscribe({ pool }, body) {
  const parsed = validateSubscriptionBody(body, { requireSubscription: false, requireCity: false });
  if (!parsed.ok) return { status: 400, body: { error: parsed.error } };
  await pool.execute('DELETE FROM push_subscriptions WHERE endpoint_hash = ?', [endpointHash(parsed.value.endpoint)]);
  return { status: 200, body: { ok: true } };
}
