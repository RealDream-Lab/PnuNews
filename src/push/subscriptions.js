import { createHash } from 'node:crypto';

// Everything about a device's push subscription that does not need the database or express: what an acceptable subscription
// looks like, which push services we talk to, and how the answers are shaped. The server later POSTs to the address a
// subscription carries, so the address is checked hard (SSRF): only the real push services of the browsers are accepted.
export const PUSH_SERVICES = Object.freeze([
  { suffix: 'fcm.googleapis.com', name: 'fcm' }, // Chrome, Edge and every Android browser
  { suffix: 'push.services.mozilla.com', name: 'mozilla' }, // Firefox
  { suffix: 'push.apple.com', name: 'apple' }, // Safari and iOS home-screen apps
  { suffix: 'notify.windows.com', name: 'wns' }, // Edge on Windows
]);

export const PUSH_SCOPES = Object.freeze(['important', 'all_manual']);
export const MAX_ENDPOINT_LENGTH = 1000;
export const MAX_SUBSCRIPTIONS = 200_000;

// null when the address is not an https address of a known push service (credentials, a port, an IP or a look-alike host all fail).
export function pushServiceOf(endpoint) {
  if (typeof endpoint !== 'string' || endpoint.length > MAX_ENDPOINT_LENGTH) return null;
  let url;
  try {
    url = new URL(endpoint);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hash) return null;
  const host = url.hostname.toLowerCase();
  const service = PUSH_SERVICES.find(({ suffix }) => host === suffix || host.endsWith(`.${suffix}`));
  return service ? service.name : null;
}

export const endpointHash = (endpoint) => createHash('sha256').update(String(endpoint)).digest('hex');

function decodedLength(value, expected, firstByte = null) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value)) return false;
  const bytes = Buffer.from(value, 'base64url');
  return bytes.length === expected && (firstByte === null || bytes[0] === firstByte);
}

// A short label of browser and system for the diagnostics table (never the whole User-Agent).
export function uaFamily(userAgent = '') {
  const ua = String(userAgent);
  const browser = /SamsungBrowser/.test(ua) ? 'samsung' : /Edg\//.test(ua) ? 'edge' : /Firefox\//.test(ua) ? 'firefox' : /(Chrome|CriOS)\//.test(ua) ? 'chrome' : /Safari\//.test(ua) ? 'safari' : 'other';
  const system = /Android/.test(ua) ? 'android' : /iPhone|iPad|iPod/.test(ua) ? 'ios' : /Windows/.test(ua) ? 'windows' : /Mac OS X/.test(ua) ? 'mac' : /Linux/.test(ua) ? 'linux' : 'other';
  return `${browser}/${system}`;
}

const positiveId = (value) => (Number.isSafeInteger(value) && value > 0 ? value : null);
const hasOwn = (object, key) => Object.hasOwn(object, key);

// body: what the reader's browser sent. Strict on purpose (unknown shapes are refused, nothing is "corrected").
// For a new subscription `city_id` is required; for a preferences update every field is optional and `null` clears a filter.
export function validateSubscriptionBody(body, { requireSubscription = true, requireCity = true } = {}) {
  const invalid = (error) => ({ ok: false, error });
  if (!body || typeof body !== 'object' || Array.isArray(body)) return invalid('درخواست معتبر نیست.');
  const value = {};

  if (requireSubscription) {
    const subscription = body.subscription;
    if (!subscription || typeof subscription !== 'object') return invalid('اشتراک اعلان معتبر نیست.');
    const service = pushServiceOf(subscription.endpoint);
    if (!service) return invalid('اشتراک اعلان معتبر نیست.');
    const keys = subscription.keys;
    if (!keys || !decodedLength(keys.p256dh, 65, 0x04) || !decodedLength(keys.auth, 16)) return invalid('اشتراک اعلان معتبر نیست.');
    value.endpoint = subscription.endpoint;
    value.p256dh = keys.p256dh;
    value.auth = keys.auth;
    value.service = service;
  } else {
    if (typeof body.endpoint !== 'string' || !pushServiceOf(body.endpoint)) return invalid('اشتراک اعلان معتبر نیست.');
    value.endpoint = body.endpoint;
  }

  if (hasOwn(body, 'city_id')) {
    const cityId = positiveId(body.city_id);
    if (!cityId) return invalid('مرکز انتخاب‌شده معتبر نیست.');
    value.cityId = cityId;
  } else if (requireCity) {
    return invalid('مرکز انتخاب‌شده معتبر نیست.');
  }
  if (hasOwn(body, 'scope')) {
    if (!PUSH_SCOPES.includes(body.scope)) return invalid('نوع خبرهای اعلان معتبر نیست.');
    value.scope = body.scope;
  }
  for (const [field, name, message] of [['category_id', 'categoryId', 'دسته‌بندی انتخاب‌شده معتبر نیست.'], ['tag_city_id', 'tagCityId', 'شهر انتخاب‌شده معتبر نیست.']]) {
    if (!hasOwn(body, field)) continue;
    if (body[field] === null) value[name] = null;
    else if (positiveId(body[field])) value[name] = body[field];
    else return invalid(message);
  }
  return { ok: true, value };
}
