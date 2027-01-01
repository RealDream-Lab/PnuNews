import { createHash } from 'node:crypto';
import express from 'express';
import { appEvents } from '../events.js';

import { createMicroCache } from '../lib/microcache.js';
import { createRateLimiter } from '../lib/ratelimit.js';
import { normalizeBrandName } from '../lib/fa.js';
import { fetchNowPlaying, makeRadioResolver, resolveNowPlayingUrl } from '../lib/nowplaying.js';
import { sanitizeBodyHtml } from '../news/content.js';
import { audienceVisibility, colleagueOrigins } from '../lib/colleague.js';
import { readerAuth } from '../lib/reader-session.js';
import { sortCategoriesByNewsCount } from '../news/category-order.js';
import { eventsForDate, tehranDateKey } from '../lib/events-calendar.js';

const FEED_SCOPES = new Set(['all', 'country', 'province', 'city']);
const VIEW_DEDUPE_MS = 30 * 60_000;
const VIEW_DEDUPE_LIMIT = 50_000;
const LIVE_CLIENT_LIMIT = 2000;
// Generous on purpose: a whole campus can sit behind one NAT address.
const LIVE_CLIENT_LIMIT_PER_IP = 50;
const faCollator = new Intl.Collator('fa', { sensitivity: 'base' });
const transcriptTimeFormatter = new Intl.DateTimeFormat('fa-IR-u-ca-persian', {
  timeZone: 'Asia/Tehran',
  year: 'numeric',
  month: 'long',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});

function formatTranscriptTime(value) {
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? transcriptTimeFormatter.format(date) : 'زمان نامشخص';
}

function idValue(value) {
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

function encodeCursor(item) {
  return Buffer.from(JSON.stringify({ published_at: item.published_at.toISOString(), id: Number(item.id) })).toString('base64url');
}

function decodeCursor(value) {
  if (typeof value !== 'string' || value.length > 256) return null;
  try {
    const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
    const id = idValue(parsed.id);
    const publishedAt = new Date(parsed.published_at);
    if (!id || !Number.isFinite(publishedAt.getTime()) || publishedAt.toISOString() !== parsed.published_at) return null;
    return { id, publishedAt };
  } catch {
    return null;
  }
}

function imageUrls(storedName) {
  if (typeof storedName !== 'string' || !/^img\/\d{4}\/(0[1-9]|1[0-2])\/[a-f\d]{32}$/i.test(storedName)) return null;
  return {
    src: `/media/${storedName}-800.webp`,
    srcset: [400, 800, 1280].map((width) => `/media/${storedName}-${width}.webp ${width}w`).join(', '),
  };
}

// Cover used when a news item has no uploaded cover (and no imported source image): one per news type.
const DEFAULT_COVERS = {
  news: { name: 'default-news', dominant_color: '#a0a6ab' },
  announcement: { name: 'default-announcement', dominant_color: '#93979d' },
};

function defaultCover(newsType) {
  const { name, dominant_color: dominantColor } = DEFAULT_COVERS[newsType] ?? DEFAULT_COVERS.news;
  return {
    src: `/covers/${name}.v1.800.webp`,
    srcset: [400, 800, 1280].map((width) => `/covers/${name}.v1.${width}.webp ${width}w`).join(', '),
    dominant_color: dominantColor,
    width: 1280,
    height: 720,
    is_default: true,
  };
}

function plainString(value, maxLength = 200) {
  return typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, maxLength) : '';
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character]);
}

function publicItem(row) {
  const image = imageUrls(row.cover_stored_name);
  return {
    id: Number(row.id),
    title: row.title,
    summary: row.summary,
    news_type: row.news_type === 'announcement' ? 'announcement' : 'news',
    category: row.category_id == null ? null : { id: Number(row.category_id), name: row.category_name },
    published_at: row.published_at.toISOString(),
    expires_at: row.expires_at?.toISOString() ?? null,
    is_pinned: Boolean(row.is_pinned),
    view_count: Number(row.view_count),
    publisher_name: row.publisher_name,
    publisher_unit: row.publisher_unit,
    source_url: row.source_url || null,
    // «staff»: an internal news (only a colleague is ever sent one); the card carries a «داخلی» label
    audience: row.audience === 'staff' ? 'staff' : 'public',
    scope: { type: row.scope_type, id: Number(row.scope_region_id), name: row.scope_name },
    cover: image ? { ...image, dominant_color: row.cover_dominant_color, width: row.cover_width, height: row.cover_height } : defaultCover(row.news_type),
  };
}

async function settingsMap(pool, keys) {
  const [rows] = await pool.query(`SELECT k, v FROM settings WHERE k IN (${keys.map(() => '?').join(',')})`, keys);
  return Object.fromEntries(rows.map((row) => [row.k, row.v]));
}

async function loadVisibleCity(pool, cityId) {
  const [rows] = await pool.execute(
    `SELECT city.id, city.name, city.parent_id AS province_id, province.name AS province_name,
            country.id AS country_id
     FROM regions city
     JOIN regions province ON province.id = city.parent_id AND province.type = 'province'
     JOIN regions country ON country.type = 'country' AND country.parent_id IS NULL
     WHERE city.id = ? AND city.type = 'city' AND city.visibility_override <> 'hide'
       AND (city.visibility_override = 'show' OR EXISTS (
         SELECT 1 FROM users u WHERE u.region_id = city.id AND u.role = 'city_admin' AND u.is_active = 1
       ))
     LIMIT 1`,
    [cityId],
  );
  return rows[0] ?? null;
}

async function visibleRegions(pool) {
  const [provinceRows] = await pool.query(
    `SELECT id, name FROM regions WHERE type = 'province' AND visibility_override <> 'hide'`,
  );
  const [cityRows] = await pool.query(
    `SELECT city.id AS city_id, city.name AS city_name, city.parent_id AS province_id
     FROM regions city
     WHERE city.type = 'city' AND city.visibility_override <> 'hide'
       AND (city.visibility_override = 'show' OR EXISTS (
         SELECT 1 FROM users u WHERE u.region_id = city.id AND u.role = 'city_admin' AND u.is_active = 1
       ))`,
  );
  const provinces = new Map(provinceRows.map((row) => [Number(row.id), { id: Number(row.id), name: row.name, cities: [] }]));
  for (const row of cityRows) {
    provinces.get(Number(row.province_id))?.cities.push({ id: Number(row.city_id), name: row.city_name });
  }
  return [...provinces.values()]
    .map((province) => ({ ...province, cities: province.cities.sort((left, right) => faCollator.compare(left.name, right.name)) }))
    .sort((left, right) => faCollator.compare(left.name, right.name));
}

// Other visible university centers of the reader's own province.
async function siblingCityIds(pool, city) {
  const [rows] = await pool.execute(
    `SELECT sibling.id FROM regions sibling
     WHERE sibling.type = 'city' AND sibling.parent_id = ? AND sibling.id <> ? AND sibling.visibility_override <> 'hide'
       AND (sibling.visibility_override = 'show' OR EXISTS (
         SELECT 1 FROM users u WHERE u.region_id = sibling.id AND u.role = 'city_admin' AND u.is_active = 1
       ))`,
    [city.province_id, city.id],
  );
  return rows.map((row) => Number(row.id));
}

// The reader's own center is always included; national, provincial and sibling-center news are the reader's choice.
async function feedRegionIds(pool, city, { country, province, siblings }) {
  const ids = [Number(city.id)];
  if (country) ids.push(Number(city.country_id));
  if (province) ids.push(Number(city.province_id));
  if (siblings) ids.push(...await siblingCityIds(pool, city));
  return ids;
}

// News the reader's center can see: published, already due, not deleted/expired, aimed at one of regionIds
// (and, when a scope is chosen, also aimed at a region of that type). Shared by the feed and the category counts.
// Only public news, unless `origins` (the region chain of a colleague, see lib/colleague.js) is given: then the internal news of those
// regions is added, always (whatever the reader's own choices about national, provincial and sibling-center news are).
function visibleNewsFilters(regionIds, scope, origins = null) {
  const marks = regionIds.map(() => '?').join(', ');
  const publicParts = [`EXISTS (SELECT 1 FROM news_targets visible_target WHERE visible_target.news_id = n.id AND visible_target.region_id IN (${marks}))`];
  const publicValues = [...regionIds];
  if (scope !== 'all') {
    publicParts.push(`EXISTS (
      SELECT 1 FROM news_targets scope_target JOIN regions scope_region ON scope_region.id = scope_target.region_id
      WHERE scope_target.news_id = n.id AND scope_region.type = ?
    )`);
    publicValues.push(scope);
  }
  // the scope tab of an internal news is the type of the region that published it
  const staffScope = scope === 'all' ? {} : {
    staffExtraSql: 'EXISTS (SELECT 1 FROM regions origin_scope WHERE origin_scope.id = n.origin_region_id AND origin_scope.type = ?)',
    staffExtraValues: [scope],
  };
  const { sql: branch, values } = audienceVisibility(origins, publicParts.join(' AND '), publicValues, staffScope);
  return {
    filters: [
      "n.status = 'published'",
      'n.published_at <= UTC_TIMESTAMP()',
      'n.deleted_at IS NULL',
      '(n.expires_at IS NULL OR n.expires_at > UTC_TIMESTAMP())',
      branch,
    ],
    values,
  };
}

// Active categories that have at least one visible news item for this reader, with that count.
async function visibleCategoryCounts(pool, regionIds, scope, origins = null) {
  const { filters, values } = visibleNewsFilters(regionIds, scope, origins);
  const [rows] = await pool.execute(
    `SELECT c.id, c.name, COUNT(*) AS news_count
     FROM news n JOIN categories c ON c.id = n.category_id AND c.is_active = 1
     WHERE ${filters.join(' AND ')}
     GROUP BY c.id, c.name`,
    values,
  );
  return sortCategoriesByNewsCount(rows).map((row) => ({ id: Number(row.id), name: row.name, news_count: Number(row.news_count) || 0 }));
}

// City tags the reader can choose: only cities of the reader's own province, each with the number of visible news tagged with it
// (most news first, then alphabetical, like the categories). A city without any visible news is not offered.
async function visibleCityTagCounts(pool, city, regionIds, scope, origins = null) {
  const { filters, values } = visibleNewsFilters(regionIds, scope, origins);
  const [rows] = await pool.execute(
    `SELECT tag_city.id, tag_city.name, COUNT(*) AS news_count
     FROM news n
     JOIN news_city_tags tag ON tag.news_id = n.id
     JOIN regions tag_city ON tag_city.id = tag.region_id AND tag_city.type = 'city'
       AND tag_city.parent_id = ? AND tag_city.visibility_override <> 'hide'
     WHERE ${filters.join(' AND ')}
     GROUP BY tag_city.id, tag_city.name`,
    [Number(city.province_id), ...values],
  );
  return sortCategoriesByNewsCount(rows).map((row) => ({ id: Number(row.id), name: row.name, news_count: Number(row.news_count) || 0 }));
}

async function feedRows(pool, city, { scope, cursor, limit, regionIds, categoryId = null, cityTagId = null, pinned = false, origins = null }) {
  const marks = regionIds.map(() => '?').join(', ');
  const { filters, values } = visibleNewsFilters(regionIds, scope, origins);
  if (categoryId) {
    filters.push('n.category_id = ?');
    values.push(categoryId);
  }
  if (cityTagId) {
    filters.push('EXISTS (SELECT 1 FROM news_city_tags city_tag WHERE city_tag.news_id = n.id AND city_tag.region_id = ?)');
    values.push(cityTagId);
  }
  if (pinned) filters.push('n.is_pinned = 1');
  if (cursor) {
    filters.push('(n.published_at < ? OR (n.published_at = ? AND n.id < ?))');
    values.push(cursor.publishedAt, cursor.publishedAt, cursor.id);
  }

  const [rows] = await pool.execute(
    `SELECT n.id, n.title, n.summary, n.news_type, n.category_id, c.name AS category_name,
            n.published_at, n.expires_at, n.is_pinned, n.view_count,
            n.publisher_name, n.publisher_unit, n.source_url,
            n.audience, cover.stored_name AS cover_stored_name, cover.width AS cover_width,
            cover.height AS cover_height, cover.dominant_color AS cover_dominant_color,
            COALESCE(matched.id, origin.id) AS scope_region_id, COALESCE(matched.type, origin.type) AS scope_type, COALESCE(matched.name, origin.name) AS scope_name
     FROM news n
     LEFT JOIN regions origin ON origin.id = n.origin_region_id
     LEFT JOIN categories c ON c.id = n.category_id
     LEFT JOIN attachments cover ON cover.id = n.cover_attachment_id
     LEFT JOIN regions matched ON matched.id = (
       SELECT target.region_id FROM news_targets target JOIN regions target_region ON target_region.id = target.region_id
       WHERE target.news_id = n.id AND target.region_id IN (${marks})
       ORDER BY FIELD(target_region.type, 'country', 'province', 'city'), (target.region_id = ?) DESC, target.region_id LIMIT 1
     )
     WHERE ${filters.join(' AND ')}
     ORDER BY n.published_at DESC, n.id DESC
     LIMIT ?`,
    [...regionIds, Number(city.id), ...values, limit + (pinned ? 0 : 1)],
  );
  return rows;
}

function injectOpenGraph(shell, { title, summary, image, canonical, siteTitle }) {
  const titleTag = `<title>${escapeHtml(title)} — ${escapeHtml(siteTitle)}</title>`;
  const descriptionTag = `<meta name="description" content="${escapeHtml(summary)}">`;
  const metadata = [
    '<meta property="og:type" content="article">',
    `<meta property="og:site_name" content="${escapeHtml(siteTitle)}">`,
    `<meta property="og:title" content="${escapeHtml(title)}">`,
    `<meta property="og:description" content="${escapeHtml(summary)}">`,
    `<meta property="og:url" content="${escapeHtml(canonical)}">`,
    `<link rel="canonical" href="${escapeHtml(canonical)}">`,
    image ? `<meta property="og:image" content="${escapeHtml(image)}"><meta name="twitter:image" content="${escapeHtml(image)}"><meta name="twitter:card" content="summary_large_image">` : '<meta name="twitter:card" content="summary">',
    `<meta name="twitter:title" content="${escapeHtml(title)}">`,
    `<meta name="twitter:description" content="${escapeHtml(summary)}">`,
  ].join('\n');
  // Function replacers: a string replacement would interpret `$&`, `$\`` etc. inside the (admin-written) title.
  return shell
    .replace(/<title>[\s\S]*?<\/title>/i, () => titleTag)
    .replace(/<meta name="description"[^>]*>/i, () => descriptionTag)
    .replace('</head>', () => `${metadata}\n</head>`);
}

function makeHtmlShell({ title, summary, image, canonical, siteTitle }) {
  const imageMeta = image
    ? `<meta property="og:image" content="${escapeHtml(image)}"><meta name="twitter:image" content="${escapeHtml(image)}"><meta name="twitter:card" content="summary_large_image">`
    : '<meta name="twitter:card" content="summary">';
  return `<!doctype html>
<html lang="fa" dir="rtl">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="theme-color" content="#0b1220">
<title>${escapeHtml(title)} — ${escapeHtml(siteTitle)}</title>
<meta name="description" content="${escapeHtml(summary)}">
<link rel="canonical" href="${escapeHtml(canonical)}">
<meta property="og:type" content="article">
<meta property="og:site_name" content="${escapeHtml(siteTitle)}">
<meta property="og:title" content="${escapeHtml(title)}">
<meta property="og:description" content="${escapeHtml(summary)}">
<meta property="og:url" content="${escapeHtml(canonical)}">
${imageMeta}
<meta name="twitter:title" content="${escapeHtml(title)}">
<meta name="twitter:description" content="${escapeHtml(summary)}">
<link rel="stylesheet" href="/reader/styles.v1.0.70.css">
<script src="/shared/theme.v1.0.70.js"></script>
</head>
<body>
<main id="app" class="reader-app"><header class="site-header"><a href="/">${escapeHtml(siteTitle)}</a></header><article class="news-page"><h1>${escapeHtml(title)}</h1><p>${escapeHtml(summary)}</p><p>برای مشاهدهٔ کامل خبر، برنامهٔ مرورگر خود را به‌روز کنید.</p></article></main>
<script type="module" src="/reader/app.v1.0.70.js"></script>
</body>
</html>`;
}

export function createPublicRouter({ pool, config, clock = Date.now, fetchImpl = fetch, events = appEvents, staticAssets, geoCountryLookup = async () => null }) {
  const router = express.Router();
  const cache = createMicroCache({ ttlMs: 15_000, maxEntries: 1000, clock });
  const rateLimit = createRateLimiter({ limit: 120, windowMs: 60_000, clock });
  // The feed has a budget of its own: the reader's quick search pages through it (12 news per request) and must not
  // use up the 120 requests the rest of the public API (config, news, categories) shares, and its answers are cached.
  const feedRateLimit = createRateLimiter({ limit: 300, windowMs: 60_000, clock });
  const isFeedRequest = (request) => request.method === 'GET' && request.originalUrl.split('?')[0] === '/api/public/feed';
  // Who is looking: null for everyone, or the region chain of a colleague (lib/colleague.js). A colleague's answers are never cached for
  // others (the cache key carries the chain) and are sent `private, no-store`, so no shared cache and no service worker keeps them.
  const authenticateReader = readerAuth({ pool, config, clock });
  async function viewerOrigins(request, response) {
    await new Promise((resolve, reject) => { authenticateReader(request, response, (error) => (error ? reject(error) : resolve())); });
    return colleagueOrigins(pool, request.reader);
  }
  const viewerKey = (origins) => (origins ? `:c${origins.join('-')}` : '');
  const cacheControl = (origins, shared) => (origins ? 'private, no-store' : shared);
  const viewDedupe = new Map();
  // One view per news and visitor address in half an hour (a refresh or a second tap is not another reader). True when counted.
  async function countView(id, request) {
    const viewKey = createHash('sha256').update(`${id}:${request.ip || request.socket.remoteAddress || 'unknown'}`).digest('hex');
    const now = clock();
    for (const [key, expiresAt] of viewDedupe) if (expiresAt <= now) viewDedupe.delete(key);
    if (viewDedupe.has(viewKey)) return false;
    await pool.execute('UPDATE news SET view_count = view_count + 1, updated_at = updated_at WHERE id = ?', [id]);
    viewDedupe.set(viewKey, now + VIEW_DEDUPE_MS);
    while (viewDedupe.size > VIEW_DEDUPE_LIMIT) viewDedupe.delete(viewDedupe.keys().next().value);
    return true;
  }
  let radioCache = { url: '', expiresAt: 0, value: null };
  const clearCaches = () => {
    cache.clear();
    radioCache = { url: '', expiresAt: 0, value: null };
  };
  events.on('news.changed', clearCaches);
  events.on('news.published', clearCaches);
  events.on('settings.changed', clearCaches);
  events.on('regions.changed', clearCaches);
  router.use(['/api/public', '/n'], (request, response, next) => (isFeedRequest(request) ? next() : rateLimit(request, response, next)));

  // Live channel: tells open readers that the feed changed so they can refetch the first page and animate it in.
  // The event carries no news data (readers refetch through the normal, cached feed endpoint).
  const liveClients = new Set();
  let liveVersion = Date.now();
  let liveTimer = null;
  const broadcastLive = () => {
    clearTimeout(liveTimer);
    liveTimer = setTimeout(() => {
      liveVersion += 1;
      for (const client of liveClients) client.write(`event: feed\nid: ${liveVersion}\ndata: ${liveVersion}\n\n`);
    }, 400);
    liveTimer.unref?.();
  };
  events.on('news.changed', broadcastLive);
  events.on('news.published', broadcastLive);
  const heartbeat = setInterval(() => { for (const client of liveClients) client.write(': ping\n\n'); }, 25_000);
  heartbeat.unref?.();

  const liveClientsByIp = new Map();
  router.get('/api/public/live', (request, response) => {
    if (liveClients.size >= LIVE_CLIENT_LIMIT) return response.status(503).json({ error: 'ظرفیت به‌روزرسانی زنده تکمیل است.' });
    // One address must not be able to hold every live slot.
    const clientKey = request.ip || request.socket.remoteAddress || 'unknown';
    const openFromIp = liveClientsByIp.get(clientKey) ?? 0;
    if (openFromIp >= LIVE_CLIENT_LIMIT_PER_IP) return response.status(429).json({ error: 'تعداد اتصال‌های زندهٔ این نشانی از حد مجاز بیشتر است.' });
    liveClientsByIp.set(clientKey, openFromIp + 1);
    request.socket.setTimeout(0);
    response.status(200).set({
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    response.flushHeaders();
    response.write('retry: 5000\n\n');
    liveClients.add(response);
    request.on('close', () => {
      liveClients.delete(response);
      const remaining = (liveClientsByIp.get(clientKey) ?? 1) - 1;
      if (remaining > 0) liveClientsByIp.set(clientKey, remaining);
      else liveClientsByIp.delete(clientKey);
    });
  });

  router.get('/media/placeholder/:color.svg', (request, response) => {
    const color = request.params.color;
    if (!/^[a-f\d]{6}$/i.test(color)) return response.status(404).end();
    response.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    response.type('image/svg+xml');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    return response.send(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 9"><rect width="16" height="9" fill="#${color}"/></svg>`);
  });

  // The server's clock, for the calendar card (the phone's own clock may be wrong). Not cached, nothing else in the answer.
  router.get('/api/public/time', feedRateLimit, (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.json({ now: clock() });
  });

  router.get('/api/public/events/today', feedRateLimit, async (request, response, next) => {
    response.setHeader('Cache-Control', 'no-store');
    try {
      const now = clock();
      const [monthStarts] = await pool.query(
        "SELECT hijri_year, hijri_month, DATE_FORMAT(starts_on, '%Y-%m-%d') AS starts_on FROM hijri_month_starts ORDER BY starts_on",
      );
      const todaysEvents = eventsForDate(now, monthStarts);
      return response.json({
        date: tehranDateKey(now),
        events: todaysEvents.map(({ title, holiday, type }) => ({ title, holiday, type })),
      });
    } catch (error) {
      return next(error);
    }
  });

  // Informational only: missing data, an unknown IP, or a lookup error must never affect reader access.
  router.get('/api/public/geo-status', feedRateLimit, async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    try {
      const countryCode = await geoCountryLookup(request.ip);
      return response.json({ country_code: typeof countryCode === 'string' && /^[A-Z]{2}$/.test(countryCode) ? countryCode : null });
    } catch {
      return response.json({ country_code: null });
    }
  });

  router.get('/api/public/config', async (request, response, next) => {
    try {
      const result = await cache.get('config', async () => {
        const [settings, provinces] = await Promise.all([
          settingsMap(pool, ['site_title', 'radio_enabled', 'radio_title', 'radio_stream_url', 'radio_nowplaying_url', 'reader_signup_enabled', 'reader_auth_method', 'strip_hint_seconds']),
          visibleRegions(pool),
        ]);
        let radio = { enabled: false };
        if (settings.radio_enabled === '1') {
          try {
            const streamUrl = new URL(settings.radio_stream_url);
            if (['http:', 'https:'].includes(streamUrl.protocol) && !streamUrl.username && !streamUrl.password && !(config.publicUrl.startsWith('https://') && streamUrl.protocol === 'http:')) {
              radio = { enabled: true, title: settings.radio_title?.trim() || 'رادیو', stream_url: streamUrl.href };
              // lets the player read "now playing" from the browser when this server cannot reach the radio
              try {
                const nowPlayingUrl = resolveNowPlayingUrl({ nowPlayingUrl: settings.radio_nowplaying_url, streamUrl: streamUrl.href });
                if (nowPlayingUrl && ['http:', 'https:'].includes(nowPlayingUrl.protocol) && !nowPlayingUrl.username && !nowPlayingUrl.password &&
                    !(config.publicUrl.startsWith('https://') && nowPlayingUrl.protocol === 'http:')) radio.nowplaying_url = nowPlayingUrl.href;
              } catch {}
            }
          } catch {}
        }
        // Whether readers can sign up and log in (switch of the main admin). Off: the reader hides every login screen and keeps bookmarks on the device.
        // auth_method says how the login screen proves a number; it carries nothing secret (the receiving line is only ever sent in the
        // answer to request-inbound, never here). A missing or damaged value means the original method, sms_send.
        const reader = { signup_enabled: settings.reader_signup_enabled === '1', auth_method: settings.reader_auth_method === 'sms_receive' ? 'sms_receive' : 'sms_send' };
        // seconds the hint of the top cards spends on each card (the main admin's choice, 0.5 to 3; one second when nothing valid is stored)
        const hint = Number(settings.strip_hint_seconds);
        const stripHintSeconds = Number.isFinite(hint) && hint >= 0.5 && hint <= 3 && Math.round(hint * 4) === hint * 4 ? hint : 1;
        return { site_title: settings.site_title || 'اخبار پیام نور', radio, reader, strip_hint_seconds: stripHintSeconds, provinces };
      });
      response.setHeader('Cache-Control', 'public, max-age=15');
      return response.json(result);
    } catch (error) {
      return next(error);
    }
  });

  // Category chips of the reader: only categories that have news for this reader's center (and the extra regions
  // the reader chose to include), each with its news count; most news first, then alphabetical.
  router.get('/api/public/categories', async (request, response, next) => {
    const cityId = idValue(request.query.city);
    const scope = String(request.query.scope ?? 'all');
    if (!cityId) return response.status(400).json({ error: 'برای دریافت دسته‌بندی‌ها باید یک مرکز دانشگاهی انتخاب کنید.' });
    if (!FEED_SCOPES.has(scope)) return response.status(400).json({ error: 'دامنهٔ نمایش معتبر نیست.' });
    const flags = {};
    for (const [name, fallback] of [['country', '1'], ['province', '1'], ['siblings', '0']]) {
      const value = String(request.query[name] ?? fallback);
      if (value !== '0' && value !== '1') return response.status(400).json({ error: 'گزینهٔ نمایش خبر معتبر نیست.' });
      flags[name] = value === '1';
    }
    try {
      const city = await loadVisibleCity(pool, cityId);
      if (!city) return response.status(400).json({ error: 'مرکز دانشگاهی انتخاب‌شده در دسترس نیست.' });
      const origins = await viewerOrigins(request, response);
      const key = `categories:${cityId}:${scope}:${Number(flags.country)}${Number(flags.province)}${Number(flags.siblings)}${viewerKey(origins)}`;
      const build = async () => {
        const regionIds = await feedRegionIds(pool, city, flags);
        const [categories, cities] = await Promise.all([
          visibleCategoryCounts(pool, regionIds, scope, origins),
          visibleCityTagCounts(pool, city, regionIds, scope, origins),
        ]);
        return { categories, cities };
      };
      // a colleague's answer is never kept (the people who publish must see a new news at once)
      const result = origins ? await build() : await cache.get(key, build);
      response.setHeader('Cache-Control', cacheControl(origins, 'public, max-age=15'));
      return response.json(result);
    } catch (error) {
      return next(error);
    }
  });

  router.get('/api/public/feed', feedRateLimit, async (request, response, next) => {
    const cityId = idValue(request.query.city);
    const scope = String(request.query.scope ?? 'all');
    const requestedLimit = Number(request.query.limit ?? 12);
    const categoryId = request.query.category == null || request.query.category === '' ? null : idValue(request.query.category);
    if (!cityId) return response.status(400).json({ error: 'برای دریافت خبر باید یک مرکز دانشگاهی انتخاب کنید.' });
    if (request.query.category != null && request.query.category !== '' && !categoryId) return response.status(400).json({ error: 'دسته‌بندی معتبر نیست.' });
    const cityTagId = request.query.tag_city == null || request.query.tag_city === '' ? null : idValue(request.query.tag_city);
    if (request.query.tag_city != null && request.query.tag_city !== '' && !cityTagId) return response.status(400).json({ error: 'تگ شهر معتبر نیست.' });
    if (!FEED_SCOPES.has(scope)) return response.status(400).json({ error: 'دامنهٔ نمایش معتبر نیست.' });
    if (!Number.isInteger(requestedLimit) || requestedLimit < 1 || requestedLimit > 12) {
      return response.status(400).json({ error: 'تعداد خبر در هر صفحه باید بین ۱ تا ۱۲ باشد.' });
    }
    const flags = {};
    for (const [name, fallback] of [['country', '1'], ['province', '1'], ['siblings', '0']]) {
      const value = String(request.query[name] ?? fallback);
      if (value !== '0' && value !== '1') return response.status(400).json({ error: 'گزینهٔ نمایش خبر معتبر نیست.' });
      flags[name] = value === '1';
    }
    const cursor = request.query.cursor ? decodeCursor(request.query.cursor) : null;
    if (request.query.cursor && !cursor) return response.status(400).json({ error: 'نشانگر صفحه معتبر نیست.' });
    try {
      const city = await loadVisibleCity(pool, cityId);
      if (!city) return response.status(400).json({ error: 'مرکز دانشگاهی انتخاب‌شده در دسترس نیست.' });
      const origins = await viewerOrigins(request, response);
      const key = `feed:${cityId}:${scope}:${categoryId ?? 0}:${cityTagId ?? 0}:${Number(flags.country)}${Number(flags.province)}${Number(flags.siblings)}:${requestedLimit}:${request.query.cursor ?? ''}${viewerKey(origins)}`;
      const build = async () => {
        const regionIds = await feedRegionIds(pool, city, flags);
        const [rows, pinnedRows] = await Promise.all([
          feedRows(pool, city, { scope, cursor, limit: requestedLimit, regionIds, categoryId, cityTagId, origins }),
          cursor ? Promise.resolve([]) : feedRows(pool, city, { scope, cursor: null, limit: 6, regionIds, categoryId, cityTagId, pinned: true, origins }),
        ]);
        const hasMore = rows.length > requestedLimit;
        const items = rows.slice(0, requestedLimit).map(publicItem);
        return {
          items,
          next_cursor: hasMore ? encodeCursor(rows[requestedLimit - 1]) : null,
          ...(cursor ? {} : { pinned: pinnedRows.map(publicItem) }),
        };
      };
      // a colleague's answer is never kept (the people who publish must see a new news at once)
      const result = origins ? await build() : await cache.get(key, build);
      response.setHeader('Cache-Control', cacheControl(origins, 'public, max-age=15'));
      return response.json(result);
    } catch (error) {
      return next(error);
    }
  });

  // A few lines about each of several news (title, summary, cover...): what the saved-news list needs for bookmarks that
  // came from another device and have nothing stored locally yet. Only news a reader may see; the others are left out.
  router.get('/api/public/news-snapshots', feedRateLimit, async (request, response, next) => {
    const ids = [...new Set(String(request.query.ids ?? '').split(',').map((part) => idValue(part.trim())).filter(Boolean))];
    if (!ids.length || ids.length > 40) return response.status(400).json({ error: 'فهرست خبرها معتبر نیست.' });
    try {
      const origins = await viewerOrigins(request, response);
      const visible = audienceVisibility(origins, 'EXISTS (SELECT 1 FROM news_targets target WHERE target.news_id = n.id)');
      const [rows] = await pool.query(
        `SELECT n.id, n.title, n.summary, n.news_type, n.published_at, n.publisher_unit, n.source_url, n.audience,
                cover.stored_name AS cover_stored_name, cover.dominant_color AS cover_dominant_color
         FROM news n LEFT JOIN attachments cover ON cover.id = n.cover_attachment_id
         WHERE n.id IN (?) AND n.status = 'published' AND n.published_at <= UTC_TIMESTAMP()
           AND n.deleted_at IS NULL AND (n.expires_at IS NULL OR n.expires_at > UTC_TIMESTAMP())
           AND ${visible.sql}`,
        [ids, ...visible.values],
      );
      const items = rows.map((row) => {
        const image = imageUrls(row.cover_stored_name);
        return {
          id: Number(row.id), title: row.title, summary: row.summary, published_at: row.published_at.toISOString(),
          publisher_unit: row.publisher_unit, source_url: row.source_url || null, audience: row.audience === 'staff' ? 'staff' : 'public',
          cover: image ? { ...image, dominant_color: row.cover_dominant_color } : defaultCover(row.news_type),
        };
      });
      response.setHeader('Cache-Control', cacheControl(origins, 'public, max-age=30'));
      return response.json({ items });
    } catch (error) {
      return next(error);
    }
  });

  router.get('/api/public/news/:id', async (request, response, next) => {
    const id = idValue(request.params.id);
    if (!id) return response.status(404).json({ error: 'خبر پیدا نشد.' });
    try {
      // An internal news is «not found» for anyone who is not a colleague of its region: the answer never says that it exists.
      const origins = await viewerOrigins(request, response);
      const visible = audienceVisibility(origins, 'EXISTS (SELECT 1 FROM news_targets target WHERE target.news_id = n.id)');
      const [rows] = await pool.execute(
        `SELECT n.id, n.title, n.summary, n.body_html, n.news_type, n.category_id, c.name AS category_name,
                n.published_at, n.expires_at, n.is_pinned, n.view_count, n.audience,
                n.publisher_name, n.publisher_unit, n.source_url, n.cover_attachment_id,
                settings.v AS byline_show_person
         FROM news n LEFT JOIN categories c ON c.id = n.category_id
         LEFT JOIN settings ON settings.k = 'byline_show_person'
         WHERE n.id = ? AND n.status = 'published' AND n.published_at <= UTC_TIMESTAMP()
           AND n.deleted_at IS NULL AND (n.expires_at IS NULL OR n.expires_at > UTC_TIMESTAMP())
           AND ${visible.sql}
         LIMIT 1`,
        [id, ...visible.values],
      );
      const news = rows[0];
      if (!news) return response.status(404).json({ error: 'خبر پیدا نشد.' });
      if (await countView(id, request)) news.view_count = Number(news.view_count) + 1;
      const [attachments] = await pool.execute(
        `SELECT id, kind, original_name, stored_name, mime, size_bytes, width, height, dominant_color
         FROM attachments WHERE news_id = ? ORDER BY id`,
        [id],
      );
      const imageAttachments = attachments.filter((attachment) => attachment.kind !== 'file').map((attachment) => ({
        id: Number(attachment.id), kind: attachment.kind, original_name: attachment.original_name,
        mime: attachment.mime, size_bytes: Number(attachment.size_bytes), width: attachment.width,
        height: attachment.height, dominant_color: attachment.dominant_color, ...imageUrls(attachment.stored_name),
      }));
      const files = attachments.filter((attachment) => attachment.kind === 'file').map((attachment) => ({
        id: Number(attachment.id), kind: 'file', original_name: attachment.original_name,
        mime: attachment.mime, size_bytes: Number(attachment.size_bytes), url: `/files/${attachment.id}`,
      }));
      const coverAttachment = attachments.find((attachment) => Number(attachment.id) === Number(news.cover_attachment_id));
      const coverImage = coverAttachment ? imageUrls(coverAttachment.stored_name) : null;
      const byline = news.byline_show_person === '0' ? { publisher_unit: news.publisher_unit } : {
        publisher_name: news.publisher_name,
        publisher_unit: news.publisher_unit,
      };
      if (origins) response.setHeader('Cache-Control', 'private, no-store');
      return response.json({
        item: {
          id: Number(news.id), title: news.title, summary: news.summary, audience: news.audience === 'staff' ? 'staff' : 'public',
          news_type: news.news_type === 'announcement' ? 'announcement' : 'news',
          body_html: sanitizeBodyHtml(news.body_html, { brand: true }),
          source_url: news.source_url || null,
          category: news.category_id == null ? null : { id: Number(news.category_id), name: news.category_name },
          published_at: news.published_at.toISOString(), expires_at: news.expires_at?.toISOString() ?? null,
          is_pinned: Boolean(news.is_pinned),
          view_count: Number(news.view_count), ...byline,
          cover: coverImage ? {
                      ...coverImage,
                      id: Number(coverAttachment.id),
                      width: coverAttachment.width,
                      height: coverAttachment.height,
                      dominant_color: coverAttachment.dominant_color,
                    } : defaultCover(news.news_type),
          images: imageAttachments, files,
        },
      });
    } catch (error) {
      return next(error);
    }
  });

  // A portal-feed news opens the original article on pnu.ac.ir, so this site's page (which counts its own views) is never loaded for it:
  // the card reports the tap here instead. Only portal news is counted this way; for any other news the answer is just the number.
  router.post('/api/public/news/:id/view', async (request, response, next) => {
    const id = idValue(request.params.id);
    if (!id) return response.status(404).json({ error: 'خبر پیدا نشد.' });
    try {
      const [rows] = await pool.execute(
        `SELECT n.view_count, n.source_url FROM news n
         WHERE n.id = ? AND n.audience = 'public' AND n.status = 'published' AND n.published_at <= UTC_TIMESTAMP()
           AND n.deleted_at IS NULL AND (n.expires_at IS NULL OR n.expires_at > UTC_TIMESTAMP())
           AND EXISTS (SELECT 1 FROM news_targets target WHERE target.news_id = n.id)
         LIMIT 1`,
        [id],
      );
      const news = rows[0];
      if (!news) return response.status(404).json({ error: 'خبر پیدا نشد.' });
      let count = Number(news.view_count);
      if (news.source_url && await countView(id, request)) count += 1;
      response.setHeader('Cache-Control', 'no-store');
      return response.json({ ok: true, view_count: count });
    } catch (error) {
      return next(error);
    }
  });

  let radioFailureLoggedAt = 0;
  router.get('/api/public/radio', async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    try {
      const settings = await settingsMap(pool, ['radio_enabled', 'radio_nowplaying_url', 'radio_stream_url']);
      if (settings.radio_enabled !== '1') return response.json({ now_playing: null });
      const url = resolveNowPlayingUrl({ nowPlayingUrl: settings.radio_nowplaying_url, streamUrl: settings.radio_stream_url });
      if (!url) return response.json({ now_playing: null });
      if (radioCache.url === url.href && radioCache.expiresAt > clock()) return response.json(radioCache.value);
      let nowPlaying = null;
      let unreachable = false;
      try {
        nowPlaying = await fetchNowPlaying(url, {
          fetchImpl, publicUrl: config.publicUrl, streamUrl: settings.radio_stream_url || '', resolvesPublic: makeRadioResolver(config.radioTrustedHosts),
        });
      } catch (error) {
        unreachable = ['network', 'internal'].includes(error.code);
        // Not an error for the visitor (the bar just shows the station), but the administrator needs to see why.
        if (clock() - radioFailureLoggedAt > 300_000) {
          radioFailureLoggedAt = clock();
          console.warn(`Radio now-playing could not be read from ${url.origin}${url.pathname}: ${error.message}`);
        }
      }
      // unreachable: this server cannot reach the radio, so the player may try from the visitor's browser instead.
      // That state is remembered longer so every poll does not wait for a new timeout.
      radioCache = { url: url.href, expiresAt: clock() + (nowPlaying ? 15_000 : unreachable ? 60_000 : 5_000), value: unreachable ? { now_playing: null, reachable: false } : { now_playing: nowPlaying } };
      return response.json(radioCache.value);
    } catch {
      return response.json({ now_playing: null });
    }
  });

  router.get('/api/public/live-transcripts', async (request, response, next) => {
    response.setHeader('Cache-Control', 'no-store');
    const before = request.query.before === undefined ? null : idValue(request.query.before);
    if (request.query.before !== undefined && !before) {
      return response.status(400).json({ error: 'نشانگر صفحه معتبر نیست.' });
    }
    try {
      const params = before ? [before, 21] : [21];
      const condition = before ? 'AND id < ?' : '';
      const [[rows], [countRows]] = await Promise.all([
        pool.query(
          `SELECT id, title,
                  DATE_FORMAT(started_at, '%Y-%m-%dT%H:%i:%sZ') AS started_at,
                  DATE_FORMAT(ended_at, '%Y-%m-%dT%H:%i:%sZ') AS ended_at
             FROM live_transcripts
            WHERE status = 'ready' AND is_enabled = 1 ${condition}
            ORDER BY id DESC
            LIMIT ?`,
          params,
        ),
        pool.query(
          "SELECT COUNT(*) AS total_count FROM live_transcripts WHERE status = 'ready' AND is_enabled = 1",
        ),
      ]);
      const totalCount = Number(countRows[0]?.total_count);
      if (!Number.isSafeInteger(totalCount) || totalCount < 0) {
        throw new Error('Live transcript count was invalid.');
      }
      const hasMore = rows.length > 20;
      const items = rows.slice(0, 20).map((row) => ({
        id: Number(row.id),
        title: row.title,
        started_at: row.started_at,
        ended_at: row.ended_at,
      }));
      return response.json({
        items,
        total_count: totalCount,
        next_cursor: hasMore ? String(items.at(-1).id) : null,
      });
    } catch (error) {
      return next(error);
    }
  });

  router.get('/api/public/live-transcripts/:id/download', async (request, response, next) => {
    response.setHeader('Cache-Control', 'no-store');
    const id = idValue(request.params.id);
    if (!id) return response.status(404).json({ error: 'متن برنامه پیدا نشد.' });
    try {
      const [rows] = await pool.query(
        `SELECT title, transcript,
                DATE_FORMAT(started_at, '%Y-%m-%dT%H:%i:%sZ') AS started_at,
                DATE_FORMAT(ended_at, '%Y-%m-%dT%H:%i:%sZ') AS ended_at
           FROM live_transcripts
          WHERE id = ? AND status = 'ready' AND is_enabled = 1
          LIMIT 1`,
        [id],
      );
      if (!rows.length) return response.status(404).json({ error: 'متن برنامه پیدا نشد.' });
      const row = rows[0];
      const title = String(row.title || '').replace(/[\r\n]/g, ' ').trim();
      const text = [
        `عنوان: ${title}`,
        `شروع: ${formatTranscriptTime(row.started_at)} (به وقت تهران)`,
        `پایان: ${formatTranscriptTime(row.ended_at)} (به وقت تهران)`,
        '',
        String(row.transcript || '').trim(),
      ].join('\n');
      response.status(200);
      response.setHeader('Content-Type', 'text/plain; charset=utf-8');
      response.setHeader('Content-Disposition', `attachment; filename="live-program-${id}.txt"`);
      return response.send(text);
    } catch (error) {
      return next(error);
    }
  });

  router.get('/n/:id', async (request, response, next) => {
    const id = idValue(request.params.id);
    if (!id) return response.status(404).type('text/plain').send('خبر پیدا نشد.');
    try {
      const [rows] = await pool.execute(
        `SELECT n.title, n.summary, n.news_type, n.published_at, cover.stored_name, settings.v AS site_title
         FROM news n
         LEFT JOIN attachments cover ON cover.id = n.cover_attachment_id
         LEFT JOIN settings ON settings.k = 'site_title'
         WHERE n.id = ? AND n.audience = 'public' AND n.status = 'published' AND n.published_at <= UTC_TIMESTAMP()
           AND n.deleted_at IS NULL AND (n.expires_at IS NULL OR n.expires_at > UTC_TIMESTAMP())
           AND EXISTS (SELECT 1 FROM news_targets target WHERE target.news_id = n.id)
         LIMIT 1`,
        [id],
      );
      const news = rows[0];
      if (!news) {
        // An internal news is shared as a plain link too: a colleague of its region gets the app (which then asks for it with their
        // session), without any title, summary or picture in the page itself; everybody else gets the same «not found» as for any missing news.
        const origins = await viewerOrigins(request, response);
        if (origins) {
          const [internal] = await pool.execute(
            `SELECT 1 FROM news n WHERE n.id = ? AND n.audience = 'staff' AND n.origin_region_id IN (${origins.map(() => '?').join(', ')})
               AND n.status = 'published' AND n.published_at <= UTC_TIMESTAMP() AND n.deleted_at IS NULL LIMIT 1`,
            [id, ...origins],
          );
          const shell = staticAssets?.get('/index.html')?.body.toString('utf8');
          if (internal.length && shell) {
            response.setHeader('Cache-Control', 'private, no-store');
            return response.type('html').send(shell);
          }
        }
        return response.status(404).type('text/plain').send('خبر پیدا نشد.');
      }
      const title = normalizeBrandName(plainString(news.title, 240));
      const summary = normalizeBrandName(plainString(news.summary, 600));
      const imagePath = imageUrls(news.stored_name)?.src ?? defaultCover(news.news_type).src;
      const image = imagePath ? new URL(imagePath, config.publicUrl).href : null;
      const siteTitle = normalizeBrandName(plainString(news.site_title || 'اخبار پیام نور', 160));
      const canonical = new URL(`/n/${id}`, config.publicUrl).href;
      const shell = staticAssets?.get('/index.html')?.body.toString('utf8');
      const html = shell ? injectOpenGraph(shell, { title, summary, image, canonical, siteTitle })
        : makeHtmlShell({ title, summary, image, canonical, siteTitle });
      response.setHeader('Cache-Control', 'public, max-age=60');
      return response.type('html').send(html);
    } catch (error) {
      return next(error);
    }
  });

  return router;
}
