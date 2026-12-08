import { canManageRegion } from '../auth/policy.js';
import { endpointHash, validateSubscriptionBody } from './subscriptions.js';
import { loadPushSettings } from '../lib/push-settings.js';
import { pushIsAvailable } from './api.js';

// «ارسال اعلان آزمایشی»: the main admin sends one test notification to the device they are holding (the reader page tells the
// server which device by its subscription address). Nothing else can be reached this way: no other device, no list, no news.
export const TEST_PAYLOAD = Object.freeze({
  title: 'آزمایش اعلان اخبار پیام‌نور',
  body: 'اگر این پیام را می‌بینید، اعلان روی این دستگاه کار می‌کند.',
  newsId: null,
});
const MIN_GAP_MS = 10_000;

export function createTestSend({ pool, config, sender, clock = Date.now }) {
  const lastByUser = new Map();

  return async function testSend(user, body) {
    if (!canManageRegion(user)) return { status: 403, body: { error: 'فقط مدیر ارشد می‌تواند اعلان آزمایشی بفرستد.' } };
    const settings = await loadPushSettings(pool);
    if (!pushIsAvailable(config, settings)) return { status: 409, body: { error: 'اعلان فعلاً فعال نیست.' } };
    const parsed = validateSubscriptionBody(body, { requireSubscription: false, requireCity: false });
    if (!parsed.ok) return { status: 400, body: { error: parsed.error } };

    const now = clock();
    if (now - (lastByUser.get(user.id) ?? 0) < MIN_GAP_MS) return { status: 429, body: { error: 'ده ثانیه صبر کنید.' } };
    lastByUser.set(user.id, now);

    const [rows] = await pool.execute('SELECT id, endpoint, p256dh, auth FROM push_subscriptions WHERE endpoint_hash = ? LIMIT 1', [endpointHash(parsed.value.endpoint)]);
    if (!rows.length) return { status: 404, body: { error: 'این دستگاه اعلان فعال ندارد.' } };

    const result = await sender.send(rows[0], TEST_PAYLOAD, { ttl: 300, urgency: 'high' });
    await pool.execute(
      result.ok ? 'UPDATE push_subscriptions SET last_success_at = NOW(), failure_count = 0 WHERE id = ?' : 'UPDATE push_subscriptions SET last_failure_at = NOW() WHERE id = ?',
      [rows[0].id],
    );
    return { status: 200, body: { ok: result.ok, status: result.status, gone: result.gone, ms: result.ms, ...(result.error ? { error: result.error } : {}) } };
  };
}
