import { createHash } from 'node:crypto';
import express from 'express';
import { lstat, mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { createAuthMiddleware, requirePasswordChanged } from './auth.js';
import { canManageAdvertisements, canTargetAdvertisementRegion } from '../auth/policy.js';
import { isObviouslyInternalHost } from '../lib/net-guard.js';
import { inspectUpload } from '../lib/file-types.js';
import { processImage } from '../lib/images.js';
import { receiveMultipart, removeTemporaryFiles } from '../lib/uploads.js';
import { createRateLimiter } from '../lib/ratelimit.js';

const MAX_WEIGHT = 1000;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;
const CAMPAIGN_FIELDS = new Set(['title', 'public_label', 'summary', 'advertiser_name', 'target_url', 'starts_at', 'ends_at', 'weight', 'active', 'target_region_ids']);
const IMAGE_WIDTHS = [400, 800, 1280];

function idValue(value) {
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

function validationError(message, status = 400) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function parseIsoUtc(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value)) return null;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return null;
  const canonicalInput = value.replace(/\.(\d{1,3})Z$/, (_, fraction) => `.${fraction.padEnd(3, '0')}Z`).replace(/Z$/, (zone) => value.includes('.') ? zone : '.000Z');
  return date.toISOString() === canonicalInput ? date : null;
}

export function normalizeAdvertisementUrl(value, publicUrl) {
  if (typeof value !== 'string' || !value.trim() || value.length > 2048 || /[\u0000-\u0020\\]/.test(value)) return null;
  const input = value.trim();
  if (input.startsWith('/') && !input.startsWith('//')) {
    try {
      const base = new URL(publicUrl);
      const target = new URL(input, base);
      if (target.origin !== base.origin) return null;
      return `${target.pathname}${target.search}${target.hash}`;
    } catch { return null; }
  }
  let url;
  try { url = new URL(input); } catch { return null; }
  if (!['http:', 'https:'].includes(url.protocol) || !url.hostname || url.username || url.password) return null;
  try {
    const base = new URL(publicUrl);
    const sameOrigin = url.origin === base.origin;
    if (!sameOrigin && isObviouslyInternalHost(url.hostname)) return null;
    return url.href;
  } catch { return null; }
}

function serializeDate(value) {
  if (value instanceof Date) return value.toISOString();
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function imagePaths(root, storedName) {
  if (typeof storedName !== 'string' || !storedName || storedName.includes('\\') || storedName.includes('\0')) return [];
  const segments = storedName.split('/');
  if (segments.some((segment) => !segment || segment === '.' || segment === '..')) return [];
  const basePath = path.resolve(root, ...segments);
  const relative = path.relative(root, basePath);
  if (!relative || relative.startsWith(`..${path.sep}`) || relative === '..' || path.isAbsolute(relative)) return [];
  return [
    ...IMAGE_WIDTHS.map((width) => `${basePath}-${width}.webp`),
    `${basePath}.watermark-v1`,
  ];
}

async function removeImageFiles(paths) {
  const results = await Promise.all(paths.map(async (filePath) => {
    try {
      await lstat(filePath);
      await rm(filePath);
      return 'deleted';
    } catch (error) {
      return error.code === 'ENOENT' ? 'missing' : 'failed';
    }
  }));
  return {
    deleted: results.filter((result) => result === 'deleted').length,
    failed: results.filter((result) => result === 'failed').length,
  };
}

function coverView(storedName, width, height, dominantColor) {
  if (!storedName) return null;
  return {
    src: `/media/${storedName}-800.webp`,
    srcset: IMAGE_WIDTHS.map((size) => `/media/${storedName}-${size}.webp ${size}w`).join(', '),
    width: Number(width), height: Number(height), dominant_color: dominantColor,
  };
}

function safeCampaign(row, targetRegionIds) {
  return {
    id: Number(row.id),
    title: row.title,
    public_label: row.public_label,
    summary: row.summary,
    advertiser_name: row.advertiser_name,
    target_url: row.target_url,
    starts_at: serializeDate(row.starts_at),
    ends_at: serializeDate(row.ends_at),
    weight: Number(row.weight),
    active: Boolean(row.active),
    target_region_ids: targetRegionIds.map(Number),
    cover: coverView(row.cover_stored_name, row.cover_width, row.cover_height, row.cover_dominant_color),
    impressions: Number(row.impressions),
    clicks: Number(row.clicks),
    created_at: serializeDate(row.created_at),
    updated_at: serializeDate(row.updated_at),
  };
}

function checkRole(user, response) {
  if (canManageAdvertisements(user)) return true;
  response.status(403).json({ error: 'اجازهٔ مدیریت تبلیغات را ندارید.' });
  return false;
}

function validateFields(input, existing, publicUrl) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length === 0) throw validationError('اطلاعات کمپین معتبر نیست.');
  for (const key of Object.keys(input)) if (!CAMPAIGN_FIELDS.has(key)) throw validationError('یکی از فیلدهای کمپین معتبر نیست.');
  const value = { title: '', public_label: 'تبلیغ', summary: '', ...existing, ...input };
  if (typeof value.title !== 'string' || !value.title.trim() || value.title.trim().length > 240) throw validationError('عنوان تبلیغ باید بین ۱ تا ۲۴۰ نویسه باشد.');
  if (typeof value.public_label !== 'string' || value.public_label.trim().length > 120) throw validationError('برچسب عمومی نباید بیش از ۱۲۰ نویسه باشد.');
  if (typeof value.summary !== 'string' || value.summary.length > 300) throw validationError('متن کوتاه تبلیغ نباید بیش از ۳۰۰ نویسه باشد.');
  if (typeof value.advertiser_name !== 'string' || !value.advertiser_name.trim() || value.advertiser_name.trim().length > 160) throw validationError('نام تبلیغ‌دهنده باید بین ۱ تا ۱۶۰ نویسه باشد.');
  const targetUrl = normalizeAdvertisementUrl(value.target_url, publicUrl);
  if (!targetUrl) throw validationError('نشانی مقصد باید URL معتبر HTTP/HTTPS یا مسیر داخلی همین سایت باشد.');
  const startsAt = value.starts_at instanceof Date ? value.starts_at : parseIsoUtc(value.starts_at);
  const endsAt = value.ends_at instanceof Date ? value.ends_at : parseIsoUtc(value.ends_at);
  if (!startsAt || !endsAt || startsAt.getTime() >= endsAt.getTime()) throw validationError('زمان شروع و پایان باید ISO UTC معتبر باشند و شروع پیش از پایان باشد.');
  if (!Number.isInteger(value.weight) || value.weight < 1 || value.weight > MAX_WEIGHT) throw validationError(`وزن نمایش باید عددی بین ۱ تا ${MAX_WEIGHT} باشد.`);
  if (typeof value.active !== 'boolean') throw validationError('وضعیت فعال‌بودن باید درست یا نادرست باشد.');
  const targetRegionIds = value.target_region_ids;
  if (!Array.isArray(targetRegionIds) || targetRegionIds.length < 1 || targetRegionIds.length > 100) throw validationError('حداقل یک و حداکثر ۱۰۰ منطقهٔ هدف انتخاب کنید.');
  const ids = targetRegionIds.map(idValue);
  if (ids.some((id) => !id) || new Set(ids).size !== ids.length) throw validationError('فهرست مناطق هدف معتبر نیست.');
  return {
    title: value.title.trim(), public_label: value.public_label.trim(), summary: value.summary.trim(), advertiser_name: value.advertiser_name.trim(),
    target_url: targetUrl, starts_at: startsAt, ends_at: endsAt, weight: value.weight, active: value.active,
    target_region_ids: ids,
  };
}

async function loadCampaign(pool, id) {
  const [rows] = await pool.execute('SELECT * FROM advertisements WHERE id = ?', [id]);
  if (!rows.length) return null;
  const [targets] = await pool.execute('SELECT region_id FROM advertisement_targets WHERE advertisement_id = ? ORDER BY region_id', [id]);
  return { row: rows[0], targets: targets.map((target) => Number(target.region_id)) };
}

async function loadRegions(pool, user) {
  const [rows] = await pool.query('SELECT id, parent_id, type, name, sort_order FROM regions WHERE type IN (\'country\', \'province\') ORDER BY sort_order, id');
  return rows.map(({ id, parent_id, type, name }) => ({ id: Number(id), parent_id: parent_id == null ? null : Number(parent_id), type, name }));
}

async function validTargets(pool, user, ids) {
  const [rows] = await pool.query('SELECT id, parent_id, type FROM regions WHERE id IN (?)', [ids]);
  if (rows.length !== ids.length || !rows.every((region) => canTargetAdvertisementRegion(user, region))) return false;
  const countries = rows.filter((region) => region.type === 'country');
  if (countries.length) return rows.length === 1 && countries.length === 1;
  if (!rows.length || rows.some((region) => region.type !== 'province')) return false;
  return new Set(rows.map((region) => Number(region.parent_id))).size === 1;
}

function audit(connection, request, action, id, meta = {}) {
  return connection.execute(
    `INSERT INTO audit_log (user_id, action, entity, entity_id, meta, ip) VALUES (?, ?, 'advertisement', ?, ?, ?)`,
    [request.user.id, action, id, JSON.stringify(meta), request.ip ?? null],
  );
}

export function createAdvertisementAdminRouter({ pool, config, clock = Date.now, uploadRoot }) {
  const router = express.Router();
  const root = path.resolve(uploadRoot);
  router.use(createAuthMiddleware(pool, config, clock), requirePasswordChanged, (request, response, next) => checkRole(request.user, response) ? next() : undefined);

  router.get('/', async (request, response, next) => {
    try {
      const regions = await loadRegions(pool, request.user);
      const [rows] = await pool.query(
        'SELECT a.* FROM advertisements a ORDER BY a.updated_at DESC, a.id DESC',
      );
      const targetMap = new Map();
      if (rows.length) {
        const ids = rows.map((row) => Number(row.id));
        const [targets] = await pool.query('SELECT advertisement_id, region_id FROM advertisement_targets WHERE advertisement_id IN (?) ORDER BY region_id', [ids]);
        for (const target of targets) {
          if (!targetMap.has(Number(target.advertisement_id))) targetMap.set(Number(target.advertisement_id), []);
          targetMap.get(Number(target.advertisement_id)).push(Number(target.region_id));
        }
      }
      return response.json({ items: rows.map((row) => safeCampaign(row, targetMap.get(Number(row.id)) ?? [])), regions });
    } catch (error) { return next(error); }
  });

  router.post('/', async (request, response, next) => {
    let connection;
    try {
      const campaign = validateFields(request.body, null, config.publicUrl);
      if (!await validTargets(pool, request.user, campaign.target_region_ids)) return response.status(400).json({ error: 'مناطق هدف با سطح دسترسی شما سازگار نیستند.' });
      connection = await pool.getConnection();
      await connection.beginTransaction();
      const [result] = await connection.execute(
        `INSERT INTO advertisements (title, public_label, summary, advertiser_name, target_url, starts_at, ends_at, weight, active, created_by, updated_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [campaign.title, campaign.public_label, campaign.summary, campaign.advertiser_name, campaign.target_url, campaign.starts_at, campaign.ends_at, campaign.weight, campaign.active ? 1 : 0, request.user.id, request.user.id],
      );
      const id = Number(result.insertId);
      for (const regionId of campaign.target_region_ids) await connection.execute('INSERT INTO advertisement_targets (advertisement_id, region_id) VALUES (?, ?)', [id, regionId]);
      await audit(connection, request, 'advertisement.create', id, { target_region_ids: campaign.target_region_ids, active: campaign.active });
      await connection.commit();
      const saved = await loadCampaign(pool, id);
      return response.status(201).json({ item: safeCampaign(saved.row, saved.targets) });
    } catch (error) {
      if (connection) await connection.rollback().catch(() => {});
      if (error.status) return response.status(error.status).json({ error: error.message });
      return next(error);
    } finally { connection?.release(); }
  });

  router.get('/:id', async (request, response, next) => {
    const id = idValue(request.params.id);
    if (!id) return response.status(400).json({ error: 'شناسهٔ تبلیغ معتبر نیست.' });
    try {
      const campaign = await loadCampaign(pool, id);
      if (!campaign || (request.user.role === 'advertising_manager' && !await validTargets(pool, request.user, campaign.targets))) return response.status(404).json({ error: 'تبلیغ پیدا نشد.' });
      return response.json({ item: safeCampaign(campaign.row, campaign.targets) });
    } catch (error) { return next(error); }
  });

  router.patch('/:id', async (request, response, next) => {
    const id = idValue(request.params.id);
    if (!id) return response.status(400).json({ error: 'شناسهٔ تبلیغ معتبر نیست.' });
    let connection;
    try {
      connection = await pool.getConnection();
      await connection.beginTransaction();
      const [rows] = await connection.execute('SELECT * FROM advertisements WHERE id = ? FOR UPDATE', [id]);
      if (!rows.length) {
        await connection.rollback();
        return response.status(404).json({ error: 'تبلیغ پیدا نشد.' });
      }
      const [targetRows] = await connection.execute('SELECT region_id FROM advertisement_targets WHERE advertisement_id = ? ORDER BY region_id', [id]);
      const existing = { ...rows[0], target_region_ids: targetRows.map((target) => Number(target.region_id)), starts_at: new Date(rows[0].starts_at), ends_at: new Date(rows[0].ends_at), active: Boolean(rows[0].active), weight: Number(rows[0].weight) };
      if (request.user.role === 'advertising_manager' && !await validTargets(pool, request.user, existing.target_region_ids)) {
        await connection.rollback();
        return response.status(404).json({ error: 'تبلیغ پیدا نشد.' });
      }
      const campaign = validateFields(request.body, existing, config.publicUrl);
      if (!await validTargets(pool, request.user, campaign.target_region_ids)) {
        await connection.rollback();
        return response.status(400).json({ error: 'مناطق هدف با سطح دسترسی شما سازگار نیستند.' });
      }
      await connection.execute(
        `UPDATE advertisements SET title = ?, public_label = ?, summary = ?, advertiser_name = ?, target_url = ?, starts_at = ?, ends_at = ?, weight = ?, active = ?, updated_by = ? WHERE id = ?`,
        [campaign.title, campaign.public_label, campaign.summary, campaign.advertiser_name, campaign.target_url, campaign.starts_at, campaign.ends_at, campaign.weight, campaign.active ? 1 : 0, request.user.id, id],
      );
      await connection.execute('DELETE FROM advertisement_targets WHERE advertisement_id = ?', [id]);
      for (const regionId of campaign.target_region_ids) await connection.execute('INSERT INTO advertisement_targets (advertisement_id, region_id) VALUES (?, ?)', [id, regionId]);
      await audit(connection, request, 'advertisement.update', id, { target_region_ids: campaign.target_region_ids, active: campaign.active });
      await connection.commit();
      const saved = await loadCampaign(pool, id);
      return response.json({ item: safeCampaign(saved.row, saved.targets) });
    } catch (error) {
      if (connection) await connection.rollback().catch(() => {});
      if (error.status) return response.status(error.status).json({ error: error.message });
      return next(error);
    } finally { connection?.release(); }
  });

  router.delete('/:id', async (request, response, next) => {
    const id = idValue(request.params.id);
    if (!id) return response.status(400).json({ error: 'شناسهٔ تبلیغ معتبر نیست.' });
    let connection;
    try {
      connection = await pool.getConnection();
      await connection.beginTransaction();
      const [rows] = await connection.execute('SELECT id, cover_stored_name FROM advertisements WHERE id = ? FOR UPDATE', [id]);
      if (!rows.length) {
        await connection.rollback();
        return response.status(404).json({ error: 'تبلیغ پیدا نشد.' });
      }
      const [targets] = await connection.execute('SELECT region_id FROM advertisement_targets WHERE advertisement_id = ? ORDER BY region_id', [id]);
      const targetIds = targets.map((target) => Number(target.region_id));
      if (request.user.role === 'advertising_manager' && !await validTargets(pool, request.user, targetIds)) {
        await connection.rollback();
        return response.status(404).json({ error: 'تبلیغ پیدا نشد.' });
      }
      await audit(connection, request, 'advertisement.delete', id, { target_region_ids: targetIds });
      await connection.execute('DELETE FROM advertisements WHERE id = ?', [id]);
      await connection.commit();
      const files = await removeImageFiles(imagePaths(root, rows[0].cover_stored_name));
      return response.json({ ok: true, cover_files_deleted: files.deleted, cover_files_failed: files.failed });
    } catch (error) {
      if (connection) await connection.rollback().catch(() => {});
      return next(error);
    } finally { connection?.release(); }
  });

  router.post('/:id/cover', async (request, response, next) => {
    const id = idValue(request.params.id);
    if (!id) return response.status(400).json({ error: 'شناسهٔ تبلیغ معتبر نیست.' });
    let multipart;
    const createdPaths = [];
    let connection;
    let oldStoredName = null;
    try {
      const existing = await loadCampaign(pool, id);
      if (!existing || (request.user.role === 'advertising_manager' && !await validTargets(pool, request.user, existing.targets))) return response.status(404).json({ error: 'تبلیغ پیدا نشد.' });
      multipart = await receiveMultipart(request, root);
      if (multipart.files.length !== 1 || multipart.files[0].fieldName !== 'cover') throw validationError('فقط یک تصویر جلد با فیلد cover پذیرفته می‌شود.');
      const file = multipart.files[0];
      const inspected = await inspectUpload(file);
      if (inspected.kind !== 'cover') throw validationError('فایل باید یک تصویر جلد معتبر باشد.', 415);
      let image;
      try { image = await processImage(file.temporaryPath, root, { kind: 'cover', now: new Date(clock()), watermark: false }); }
      catch { throw validationError('پردازش تصویر ناموفق بود؛ فرمت و ابعاد تصویر را بررسی کنید.', 415); }
      createdPaths.push(...image.variants.map((variant) => variant.path));
      await removeTemporaryFiles(multipart.files);
      connection = await pool.getConnection();
      await connection.beginTransaction();
      const [lockedRows] = await connection.execute('SELECT cover_stored_name FROM advertisements WHERE id = ? FOR UPDATE', [id]);
      if (!lockedRows.length) throw validationError('تبلیغ پیدا نشد.', 404);
      oldStoredName = lockedRows[0].cover_stored_name;
      await connection.execute(
        `UPDATE advertisements SET cover_stored_name = ?, cover_size_bytes = ?, cover_width = ?, cover_height = ?, cover_dominant_color = ?, updated_by = ? WHERE id = ?`,
        [image.storedName, image.sizeBytes, image.width, image.height, image.dominantColor, request.user.id, id],
      );
      await audit(connection, request, 'advertisement.cover_update', id, { mime: image.mime, size_bytes: image.sizeBytes });
      await connection.commit();
      if (oldStoredName) await Promise.all(imagePaths(root, oldStoredName).map((filePath) => rm(filePath, { force: true })));
      return response.json({ cover: coverView(image.storedName, image.width, image.height, image.dominantColor) });
    } catch (error) {
      if (connection) await connection.rollback().catch(() => {});
      await Promise.all(createdPaths.map((filePath) => rm(filePath, { force: true })));
      if (multipart) await removeTemporaryFiles(multipart.files);
      if (error.status) return response.status(error.status).json({ error: error.message });
      if (error.message?.startsWith('حجم')) return response.status(413).json({ error: error.message });
      if (/فرمت|پسوند|محتوای فایل|ساختار|نوع فایل|UTF-8|باینری|ابعاد|HEIC/.test(error.message ?? '')) return response.status(415).json({ error: error.message });
      if (/چندبخشی|فیلدهای درخواست|تعداد فایل‌های درخواست|فایلی برای بارگذاری|بارگذاری پیش از پایان/.test(error.message ?? '')) return response.status(400).json({ error: error.message });
      return next(error);
    } finally { connection?.release(); }
  });
  return router;
}


async function cityScope(pool, cityId) {
  const [rows] = await pool.execute(
    `SELECT city.id AS city_id, province.id AS province_id, country.id AS country_id
     FROM regions city JOIN regions province ON province.id = city.parent_id
     JOIN regions country ON country.id = province.parent_id
     WHERE city.id = ? AND city.type = 'city' AND province.type = 'province' AND country.type = 'country'`,
    [cityId],
  );
  if (!rows.length) return null;
  return [Number(rows[0].city_id), Number(rows[0].province_id), Number(rows[0].country_id)];
}

export function createAdvertisementPublicRouter({ pool, config, clock = Date.now }) {
  const router = express.Router();
  const rateLimit = createRateLimiter({ limit: 120, windowMs: 60_000, clock });
  router.use('/api/public/ads', rateLimit);

  router.get('/api/public/ads', async (request, response, next) => {
    const cityId = idValue(request.query.city);
    if (!cityId) return response.status(400).json({ error: 'شناسهٔ مرکز معتبر نیست.' });
    try {
      const scope = await cityScope(pool, cityId);
      if (!scope) return response.status(400).json({ error: 'مرکز انتخاب‌شده معتبر نیست.' });
      const [rows] = await pool.query(
        `SELECT DISTINCT a.id, a.title, a.public_label, a.summary, a.target_url, a.ends_at, a.weight, a.impressions, a.clicks, a.cover_stored_name,
                a.cover_width, a.cover_height, a.cover_dominant_color
         FROM advertisements a JOIN advertisement_targets t ON t.advertisement_id = a.id
         WHERE a.active = 1 AND a.starts_at <= UTC_TIMESTAMP() AND a.ends_at > UTC_TIMESTAMP()
           AND t.region_id IN (?) ORDER BY a.id`,
        [scope],
      );
      const items = rows.map((row) => ({
        id: Number(row.id), title: row.title, public_label: row.public_label, summary: row.summary, target_url: row.target_url,
        ends_at: serializeDate(row.ends_at), weight: Number(row.weight), impressions: Number(row.impressions), clicks: Number(row.clicks),
        cover: coverView(row.cover_stored_name, row.cover_width, row.cover_height, row.cover_dominant_color),
        click_url: `/api/public/ads/${Number(row.id)}/click`,
      }));
      response.setHeader('Cache-Control', 'private, no-store');
      return response.json({ items });
    } catch (error) { return next(error); }
  });

  router.post('/api/public/ads/:id/impression', async (request, response, next) => {
    const id = idValue(request.params.id);
    const token = request.body?.session_token;
    if (!id || typeof token !== 'string' || !TOKEN_PATTERN.test(token)) return response.status(400).json({ error: 'شناسه یا توکن نشست معتبر نیست.' });
    const sessionHash = createHash('sha256').update(token).digest();
    let connection;
    try {
      connection = await pool.getConnection();
      await connection.beginTransaction();
      const [result] = await connection.execute(
        `INSERT IGNORE INTO advertisement_impressions (advertisement_id, session_hash)
         SELECT a.id, ? FROM advertisements a WHERE a.id = ? AND a.active = 1
           AND a.starts_at <= UTC_TIMESTAMP() AND a.ends_at > UTC_TIMESTAMP()`,
        [sessionHash, id],
      );
      const counted = Number(result.affectedRows) === 1;
      if (counted) await connection.execute('UPDATE advertisements SET impressions = impressions + 1 WHERE id = ?', [id]);
      await connection.commit();
      response.setHeader('Cache-Control', 'no-store');
      return response.json({ ok: true, counted });
    } catch (error) {
      if (connection) await connection.rollback().catch(() => {});
      return next(error);
    } finally { connection?.release(); }
  });

  router.get('/api/public/ads/:id/click', async (request, response, next) => {
    const id = idValue(request.params.id);
    if (!id) return response.status(400).json({ error: 'شناسهٔ تبلیغ معتبر نیست.' });
    try {
      const [rows] = await pool.execute(
        `SELECT a.target_url FROM advertisements a WHERE a.id = ? AND a.active = 1
         AND a.starts_at <= UTC_TIMESTAMP() AND a.ends_at > UTC_TIMESTAMP()`,
        [id],
      );
      if (!rows.length) return response.status(404).json({ error: 'تبلیغ در دسترس نیست.' });
      const destination = normalizeAdvertisementUrl(rows[0].target_url, config.publicUrl);
      if (!destination) return response.status(410).json({ error: 'نشانی مقصد دیگر معتبر نیست.' });
      const redirect = destination.startsWith('/') ? new URL(destination, config.publicUrl).href : destination;
      await pool.execute('UPDATE advertisements SET clicks = clicks + 1 WHERE id = ? AND active = 1 AND starts_at <= UTC_TIMESTAMP() AND ends_at > UTC_TIMESTAMP()', [id]);
      response.setHeader('Cache-Control', 'no-store');
      return response.redirect(302, redirect);
    } catch (error) { return next(error); }
  });
  return router;
}
