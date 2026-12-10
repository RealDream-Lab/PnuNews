import { redactForLog } from '../lib/log-redact.js';

// Sends one Web Push message through the `web-push` library. The library is loaded on first use, so a server that does not have it
// installed (yet) still starts and every other part of the site is untouched; only sending answers a clear "not installed".
// An answer never carries the subscription address or a key: a failure is a status code plus a short, redacted reason.
// «Retry-After» as milliseconds (seconds or a date), at most a minute; null when absent or unreadable.
function retryAfterMs(headers, now) {
  const raw = headers?.['retry-after'];
  if (raw == null) return null;
  const seconds = Number(raw);
  const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(String(raw)) - now;
  return Number.isFinite(ms) ? Math.min(60_000, Math.max(0, Math.round(ms))) : null;
}

export function createPushSender({ config, importWebPush = () => import('web-push'), clock = Date.now } = {}) {
  let loading = null;

  function load() {
    loading ??= importWebPush().then((module) => {
      const webpush = module.default ?? module;
      webpush.setVapidDetails(config.push.subject, config.push.publicKey, config.push.privateKey);
      return webpush;
    });
    // a failed load (library missing) must not be remembered forever: after an install the next try works without a restart
    loading.catch(() => { loading = null; });
    return loading;
  }

  return {
    // true when the library can be loaded (the dashboard shows it, and push cannot be turned on without it)
    ready: () => load().then(() => true, () => false),

    configured: () => Boolean(config?.push?.publicKey && config.push.privateKey && config.push.subject),

    // subscription: a row of push_subscriptions ({ endpoint, p256dh, auth }); payload: a plain object (becomes JSON)
    async send(subscription, payload, { ttl = 3600, urgency = 'normal', topic } = {}) {
      let webpush;
      try {
        webpush = await load();
      } catch {
        return { ok: false, status: null, gone: false, ms: 0, error: 'کتابخانهٔ web-push روی سرور نصب نیست.' };
      }
      const started = clock();
      try {
        const reply = await webpush.sendNotification(
          { endpoint: subscription.endpoint, keys: { p256dh: subscription.p256dh, auth: subscription.auth } },
          JSON.stringify(payload),
          { TTL: ttl, urgency, ...(topic ? { topic } : {}), timeout: 15_000, ...(config.push.proxy ? { proxy: config.push.proxy } : {}) },
        );
        return { ok: true, status: reply.statusCode, gone: false, ms: clock() - started };
      } catch (error) {
        const status = Number.isInteger(error.statusCode) ? error.statusCode : null;
        const reason = redactForLog(String(error.body || error.code || error.message || 'خطای نامشخص')).replace(/\s+/g, ' ').slice(0, 160);
        // 404 / 410: the push service says this subscription no longer exists
        return { ok: false, status, gone: status === 404 || status === 410, ms: clock() - started, retryAfterMs: retryAfterMs(error.headers, clock()), error: reason };
      }
    },
  };
}
