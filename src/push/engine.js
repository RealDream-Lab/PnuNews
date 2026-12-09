import { appEvents } from '../events.js';
import { loadPushSettings } from '../lib/push-settings.js';
import { pushIsAvailable } from './api.js';
import { buildPayload, decideNewsPush } from './decide.js';
import { inQuietHours, tehranDay } from './schedule.js';
import { createPushStore } from './store.js';

// The push engine: when a news is published it decides, once, whether to announce it, waits out the quiet hours, and sends it to the
// matching devices in small batches. Rules only: SQL is in store.js, the HTTP call in sender.js, the clock and the pause are parameters.
export const STALE_PENDING_MS = 18 * 3_600_000; // waited out the whole night and still not sent: the news is no longer news
export const MAX_FAILURES = 5; // failures in a row before a device is disabled
export const CONCURRENCY = 10;
const RETRY_DELAYS_MS = [1_000, 4_000];
const MAX_RETRY_WAIT_MS = 10_000;
const TTL_IMPORTANT_S = 6 * 3600;
const TTL_NORMAL_S = 3600;

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const yieldToServer = () => new Promise((resolve) => setImmediate(resolve));

export function createPushEngine({ pool, config, sender, store = createPushStore(pool), events = appEvents, clock = Date.now, sleep = pause, intervalMs = 20_000, log = console } = {}) {
  let timer = null;
  let ticking = false;
  let lastCleanup = 0;
  const errorLine = (what, error) => log.error?.(`Push ${what} failed: ${String(error?.message ?? error).replace(/[A-Za-z0-9_-]{32,}/g, '[token]')}`);

  // A failed send is tried again only when it may succeed later: the service is busy (429), broken (5xx) or unreachable (no status).
  async function sendWithRetry(subscription, payload, options) {
    let result;
    for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt += 1) {
      result = await sender.send(subscription, payload, options);
      const retryable = !result.ok && (result.status === null || result.status === 429 || result.status >= 500);
      if (!retryable || attempt === RETRY_DELAYS_MS.length) break;
      await sleep(Math.min(MAX_RETRY_WAIT_MS, result.retryAfterMs ?? RETRY_DELAYS_MS[attempt]));
    }
    return result;
  }

  async function sendBatch(devices, payload, options) {
    const outcomes = [];
    for (let index = 0; index < devices.length; index += CONCURRENCY) {
      const slice = devices.slice(index, index + CONCURRENCY);
      outcomes.push(...await Promise.all(slice.map(async (device) => ({ id: device.id, result: await sendWithRetry(device, payload, options) }))));
    }
    return {
      delivered: outcomes.filter((item) => item.result.ok).map((item) => item.id),
      gone: outcomes.filter((item) => item.result.gone).map((item) => item.id),
      failed: outcomes.filter((item) => !item.result.ok && !item.result.gone).map((item) => item.id),
    };
  }

  // A news was published: queue it once when it qualifies. Nothing at all is written while push is off, so turning push on later
  // never announces news that were published before.
  async function onPublished(newsId) {
    const settings = await loadPushSettings(pool);
    if (!pushIsAvailable(config, settings)) return false;
    const news = await store.loadNews(newsId);
    if (!decideNewsPush(news, settings, clock()).push) return false;
    return store.insertPending(newsId);
  }

  async function sendNews(newsId) {
    const settings = await loadPushSettings(pool);
    const now = clock();
    if (!pushIsAvailable(config, settings)) return store.finish(newsId, { state: 'skipped', reason: 'disabled' });
    const news = await store.loadNews(newsId);
    const decision = decideNewsPush(news, settings, now);
    // The news may have been unpublished, deleted, made internal or un-flagged since it was queued
    if (!decision.push) return store.finish(newsId, { state: 'skipped', reason: decision.reason });

    const payload = buildPayload(news, now);
    const options = { ttl: decision.important ? TTL_IMPORTANT_S : TTL_NORMAL_S, urgency: decision.important ? 'high' : 'normal', topic: `news-${newsId}` };
    const totals = { recipients: 0, delivered: 0, gone: 0, failed: 0 };
    const day = tehranDay(now);
    let afterId = 0;
    try {
      for (;;) {
        const devices = await store.nextSubscribers(news, { afterId, day, cap: settings.daily_cap, important: decision.important });
        if (!devices.length) break;
        afterId = devices.at(-1).id;
        const outcome = await sendBatch(devices, payload, options);
        await store.recordBatch({ ...outcome, day, maxFailures: MAX_FAILURES });
        totals.recipients += devices.length;
        totals.delivered += outcome.delivered.length;
        totals.gone += outcome.gone.length;
        totals.failed += outcome.failed.length;
        // never hold the server for a long list: let requests in between batches
        await yieldToServer();
        // the main admin may turn push off while a long batch is running: stop at the next batch
        if (!pushIsAvailable(config, await loadPushSettings(pool))) {
          await store.finish(newsId, { state: 'sent', reason: 'stopped', ...totals });
          return store.audit(newsId, { ...totals, stopped: true });
        }
      }
    } catch (error) {
      errorLine('sending', error);
      // some devices may already have it: counted as sent, never repeated
      await store.finish(newsId, { state: 'sent', reason: 'error', ...totals });
      return store.audit(newsId, { ...totals, error: true });
    }
    await store.finish(newsId, { state: 'sent', ...totals });
    return store.audit(newsId, { ...totals, ms: clock() - now });
  }

  // One pass: send the queued news whose time has come. Returns the ids it handled.
  async function tick() {
    if (ticking) return [];
    ticking = true;
    const handled = [];
    try {
      const settings = await loadPushSettings(pool);
      for (const { newsId, createdMs } of await store.listPending(5)) {
        const now = clock();
        if (now - createdMs > STALE_PENDING_MS) {
          await store.finish(newsId, { state: 'skipped', reason: 'stale' });
          handled.push(newsId);
          continue;
        }
        // quiet hours: the news waits (still queued) and goes out when the window ends
        if (pushIsAvailable(config, settings) && inQuietHours(now, settings)) continue;
        if (!(await store.claim(newsId))) continue;
        await sendNews(newsId);
        handled.push(newsId);
      }
      if (clock() - lastCleanup >= 3_600_000) {
        lastCleanup = clock();
        await store.cleanup(tehranDay(clock()));
      }
    } finally {
      ticking = false;
    }
    return handled;
  }

  const safeTick = () => tick().catch((error) => errorLine('worker', error));
  const onPublishedEvent = (event) => {
    onPublished(Number(event?.id)).then((queued) => queued && safeTick()).catch((error) => errorLine('queueing', error));
  };

  return {
    tick,
    onPublished,
    async start() {
      if (timer) return;
      try {
        await store.closeInterrupted();
      } catch (error) {
        errorLine('recovery', error);
      }
      events.on('news.published', onPublishedEvent);
      timer = setInterval(safeTick, intervalMs);
      timer.unref?.();
    },
    stop() {
      if (!timer) return;
      clearInterval(timer);
      timer = null;
      events.off('news.published', onPublishedEvent);
    },
  };
}
