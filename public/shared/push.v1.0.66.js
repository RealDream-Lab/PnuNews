// Push notifications for the reader: what this browser can do, turning them on and off, and keeping the chosen center in step.
// Loaded on demand (when the settings dialog opens or a subscribed reader changes center), never on the first paint.
//
// The reader's choice lives in localStorage under PUSH_KEY ({ on, city, scope }) and, for the service worker, in a cache entry
// (a worker has no localStorage; it needs the choice to renew an expired subscription).
export const PUSH_KEY = 'pnu.push';
const WORKER_PREFS = '/__push-prefs';
const WORKER_CACHE = 'pnunews-push-v1';
export const SUBSCRIBE_TIMEOUT_MS = 30_000;

export class PushError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export function pushEnvironment() {
  const userAgent = navigator.userAgent ?? '';
  const ios = /iphone|ipad|ipod/i.test(userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const standalone = Boolean(navigator.standalone) || Boolean(globalThis.matchMedia?.('(display-mode: standalone)').matches);
  const supported = 'serviceWorker' in navigator && 'PushManager' in globalThis && 'Notification' in globalThis;
  return {
    supported,
    // iOS only lets an app on the Home Screen use push; in a Safari tab the API is simply absent.
    needsInstall: ios && !standalone && !supported,
    permission: 'Notification' in globalThis ? Notification.permission : 'denied',
  };
}

export function storedChoice() {
  try {
    const saved = JSON.parse(localStorage.getItem(PUSH_KEY) ?? 'null');
    if (saved?.on && Number.isSafeInteger(saved.city) && (saved.scope === 'important' || saved.scope === 'all_manual')) return saved;
  } catch {}
  return null;
}

async function remember(choice) {
  try {
    if (choice) localStorage.setItem(PUSH_KEY, JSON.stringify({ on: true, city: choice.cityId, scope: choice.scope }));
    else localStorage.removeItem(PUSH_KEY);
  } catch {}
  try {
    const cache = await caches.open(WORKER_CACHE);
    if (choice) await cache.put(WORKER_PREFS, new Response(JSON.stringify({ cityId: choice.cityId, scope: choice.scope }), { headers: { 'Content-Type': 'application/json' } }));
    else await cache.delete(WORKER_PREFS);
  } catch {}
}

export async function fetchPushConfig() {
  try {
    const response = await fetch('/api/public/push/config', { headers: { accept: 'application/json' } });
    if (!response.ok) return { enabled: false };
    const data = await response.json();
    return data?.enabled && typeof data.publicKey === 'string' ? { enabled: true, publicKey: data.publicKey } : { enabled: false };
  } catch {
    return { enabled: false };
  }
}

async function send(method, path, body) {
  const response = await fetch(`/api/public/push/${path}`, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const data = await response.json().catch(() => ({}));
  return { ok: response.ok, status: response.status, error: data.error };
}

export async function currentSubscription() {
  if (!pushEnvironment().supported) return null;
  try {
    const registration = await navigator.serviceWorker.ready;
    return await registration.pushManager.getSubscription();
  } catch {
    return null;
  }
}

// What the settings row shows: whether push is on here for real (a stored choice without a live subscription, or with the permission
// withdrawn in the browser, counts as off and the stale choice is dropped).
function urlBase64ToBytes(value) {
  const raw = atob(value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (value.length % 4)) % 4));
  return Uint8Array.from(raw, (char) => char.charCodeAt(0));
}

async function subscribeWithTimeout(registration, publicKey, timeoutMs = SUBSCRIBE_TIMEOUT_MS) {
  let timer;
  try {
    return await Promise.race([
      registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlBase64ToBytes(publicKey) }),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new PushError('timeout', 'اتصال به سرویس اعلان برقرار نشد.')), timeoutMs); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

let restoringSubscription = null;

async function restoreSubscription(choice, publicKey) {
  if (restoringSubscription) return restoringSubscription;
  restoringSubscription = (async () => {
    let subscription = null;
    try {
      const registration = await navigator.serviceWorker.ready;
      subscription = await subscribeWithTimeout(registration, publicKey);
      const reply = await send('POST', 'subscribe', {
        subscription: subscription.toJSON(),
        city_id: choice.city,
        scope: choice.scope,
      });
      if (!reply.ok) {
        await subscription.unsubscribe().catch(() => {});
        return null;
      }
      await remember({ cityId: choice.city, scope: choice.scope });
      return subscription;
    } catch {
      if (subscription) await subscription.unsubscribe().catch(() => {});
      return null;
    }
  })();
  try {
    return await restoringSubscription;
  } finally {
    restoringSubscription = null;
  }
}

export async function currentState({ publicKey } = {}) {
  const environment = pushEnvironment();
  const choice = storedChoice();
  if (!environment.supported) return { ...environment, active: false, scope: choice?.scope ?? 'all_manual', subscriptionMissing: false };
  let subscription = environment.permission === 'granted' ? await currentSubscription() : null;
  if (!subscription && choice && environment.permission === 'granted' && typeof publicKey === 'string' && publicKey) {
    subscription = await restoreSubscription(choice, publicKey);
  }
  const active = Boolean(subscription && choice);
  return {
    ...environment,
    active,
    scope: choice?.scope ?? 'all_manual',
    subscriptionMissing: Boolean(choice && environment.permission === 'granted' && !subscription),
  };
}

// MUST be called straight from the tap on the switch: browsers (Safari above all) only show the permission question for a call that
// still belongs to the tap, so the question is the very first thing here, before any await.
export function enablePush({ publicKey, cityId, scope = 'all_manual', timeoutMs = SUBSCRIBE_TIMEOUT_MS }) {
  const permissionAsked = Notification.requestPermission();
  return (async () => {
    if ((await permissionAsked) !== 'granted') throw new PushError('denied', 'اجازهٔ اعلان داده نشد.');
    const registration = await navigator.serviceWorker.ready;
    let subscription = await registration.pushManager.getSubscription();
    const created = !subscription;
    try {
      subscription ??= await subscribeWithTimeout(registration, publicKey, timeoutMs);
    } catch (error) {
      throw error instanceof PushError ? error : new PushError('unavailable', 'اتصال به سرویس اعلان برقرار نشد.');
    }
    let reply;
    try {
      reply = await send('POST', 'subscribe', { subscription: subscription.toJSON(), city_id: cityId, scope });
    } catch {
      reply = { ok: false, error: 'ارتباط با سرور برقرار نشد.' };
    }
    if (!reply.ok) {
      if (created) await subscription.unsubscribe().catch(() => {});
      throw new PushError('server', reply.error || 'ثبت اعلان ناموفق بود.');
    }
    await remember({ cityId, scope });
    return { scope };
  })();
}

export async function disablePush() {
  const subscription = await currentSubscription();
  await remember(null);
  if (!subscription) return;
  try { await send('POST', 'unsubscribe', { endpoint: subscription.endpoint }); } catch {}
  await subscription.unsubscribe().catch(() => {});
}

// The reader moved to another center or changed the kind of news. Quietly ignored when push is not on or the network is down
// (the stored choice is only updated after the server accepted it, so the next call tries again).
export async function updatePushPreferences({ cityId, scope }) {
  const choice = storedChoice();
  if (!choice) return false;
  const next = { cityId: cityId ?? choice.city, scope: scope ?? choice.scope };
  const subscription = await currentSubscription();
  if (!subscription) return false;
  try {
    let reply = await send('PATCH', 'preferences', { endpoint: subscription.endpoint, city_id: next.cityId, scope: next.scope });
    // The server no longer knows this device (its table was cleaned): register it again instead of staying silent.
    if (reply.status === 404) reply = await send('POST', 'subscribe', { subscription: subscription.toJSON(), city_id: next.cityId, scope: next.scope });
    if (!reply.ok) return false;
    await remember(next);
    return true;
  } catch {
    return false;
  }
}

// Main admin only (the server refuses everyone else): one test notification to this very device, to see push work end to end.
export async function sendTestPush() {
  const subscription = await currentSubscription();
  if (!subscription) throw new PushError('none', 'اعلان روی این دستگاه فعال نیست.');
  const response = await fetch('/api/admin/push/test', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ endpoint: subscription.endpoint }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new PushError('server', data.error || 'ارسال آزمایشی ناموفق بود.');
  return data;
}
