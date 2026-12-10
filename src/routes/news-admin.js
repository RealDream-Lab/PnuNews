import express from 'express';
import { appEvents, emitNewsPublished } from '../events.js';
import { ensureDefaultCategory } from '../news/default-category.js';
import { AUDIENCES } from '../lib/colleague.js';
import { canAssignNews, canDeleteNews, canEditNews, canPublishTo, canViewNews, newsVisibilitySql } from '../auth/policy.js';
import { normalizeNewsInput, sanitizeBodyHtml } from '../news/content.js';
import { FLAG_LIFETIME_HOURS, flagsExpiredFor, flagsHaveExpired } from '../news/flag-expiry.js';
import { normalizeFa } from '../lib/fa.js';
import { syncCityTags } from '../lib/city-tags.js';
import { createNewsAttachmentRouter } from './news-attachments.js';

const NEWS_STATUSES = new Set(['draft', 'scheduled', 'published']);
const NEWS_TYPES = new Set(['news', 'announcement']);

function idValue(value) {
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

// The admin lists are ordered by the date printed on each row: the publication time (drafts, which have none, by their last change),
// newest first. Editing or tagging a news must not move it, and an old news imported late must not jump to the top.
const SORT_AT_SQL = 'COALESCE(n.published_at, n.updated_at)';

function cursorEncode(item) {
  const at = item.sort_at instanceof Date ? item.sort_at : new Date(item.sort_at);
  return Buffer.from(JSON.stringify({ sortAt: at.toISOString(), id: Number(item.id) })).toString('base64url');
}

function cursorDecode(value) {
  try {
    const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
    const id = idValue(parsed.id);
    const sortAt = new Date(parsed.sortAt);
    if (!id || !Number.isFinite(sortAt.getTime())) return null;
    return { id, sortAt };
  } catch {
    return null;
  }
}

function parseDate(value) {
  if (value == null || value === '') return null;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value)) return undefined;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date : undefined;
}

function cleanTitleAndContent(input) {
  const content = normalizeNewsInput(input);
  if (!content.title || content.title.length > 240 || content.summary.length > 600) return null;
  return content;
}

async function loadRegions(pool) {
  const [regions] = await pool.query('SELECT id, parent_id, type, name, code, sort_order FROM regions');
  return regions;
}

async function loadNews(pool, id) {
  const [rows] = await pool.execute(
    `SELECT n.*, creator.role AS created_by_role, creator.full_name AS created_by_name,
            creator.region_id AS created_by_region_id,
            creator.is_active AS created_by_is_active,
            cover.stored_name AS cover_stored_name,
            cover.width AS cover_width, cover.height AS cover_height,
            cover.dominant_color AS cover_dominant_color
     FROM news n
     JOIN users creator ON creator.id = n.created_by
     LEFT JOIN attachments cover ON cover.id = n.cover_attachment_id
     WHERE n.id = ? AND n.deleted_at IS NULL LIMIT 1`,
    [id],
  );
  return rows[0] ?? null;
}

async function loadTargets(pool, newsId) {
  const [rows] = await pool.execute(
    `SELECT r.id, r.parent_id, r.type, r.name
     FROM news_targets nt JOIN regions r ON r.id = nt.region_id
     WHERE nt.news_id = ? ORDER BY r.sort_order, r.id`,
    [newsId],
  );
  return rows;
}

async function validateTargets(pool, user, targetIds, regions, keepIds = []) {
  if (!Array.isArray(targetIds) || targetIds.length > 100) return null;
  const ids = targetIds.map(idValue);
  if (ids.some((id) => !id) || new Set(ids).size !== ids.length) return null;
  if (!ids.length) return [];
  const regionMap = new Map(regions.map((region) => [Number(region.id), region]));
  const targets = ids.map((id) => regionMap.get(id));
  const kept = new Set(keepIds.map(Number));
  // Targets already attached to the news were validated when they were added; a moderator (e.g. the
  // central PR user editing a province's news) must be able to keep them even if they could not add them.
  if (targets.some((region) => !region || (!kept.has(Number(region.id)) && !canPublishTo(user, region, regions)))) return null;
  return targets;
}

async function getPolicyNews(pool, user, id) {
  const [news, regions] = await Promise.all([
    loadNews(pool, id),
    loadRegions(pool),
  ]);
  if (!news) return null;
  news._regions = regions;
  const canView = canViewNews(user, news, { regions });
  return { news, regions, canView, canEdit: canView && canEditNews(user, news, { regions }) };
}

function publisherUnit(creatorRole, region) {
  if (region.type === 'country') return creatorRole === 'country_admin' || creatorRole === 'domain_user' ? 'روابط عمومی سازمان مرکزی' : 'روابط عمومی کل کشور';
  if (region.type === 'province') return `دانشگاه پیام نور استان ${region.name}`;
  return `دانشگاه پیام نور ${region.name}`;
}

function auditNews(connection, userId, action, newsId, request, meta = null) {
  return connection.execute(
    `INSERT INTO audit_log (user_id, action, entity, entity_id, meta, ip)
     VALUES (?, ?, 'news', ?, ?, ?)`,
    [userId, action, newsId, meta ? JSON.stringify(meta) : null, request.ip ?? null],
  );
}

async function updateNewsTargets(connection, newsId, targets) {
  await connection.execute('DELETE FROM news_targets WHERE news_id = ?', [newsId]);
  for (const target of targets) {
    await connection.execute('INSERT INTO news_targets (news_id, region_id) VALUES (?, ?)', [newsId, target.id]);
  }
}

export function createNewsAdminRouter({ pool, clock = Date.now, uploadRoot }) {
  const router = express.Router();

  router.get('/', async (request, response, next) => {
    try {
      const regions = await loadRegions(pool);
      const clauses = ['n.deleted_at IS NULL'];
      const values = [];
      const visibility = newsVisibilitySql(request.user, regions);
      if (visibility) {
        clauses.push(visibility.sql);
        values.push(...visibility.values);
      }
      const status = request.query.status;
      if (status && status !== 'all') {
        if (!NEWS_STATUSES.has(status)) return response.status(400).json({ error: 'وضعیت خبر معتبر نیست.' });
        clauses.push('n.status = ?');
        values.push(status);
      }
      const type = request.query.type;
      if (type && type !== 'all') {
        if (!NEWS_TYPES.has(type)) return response.status(400).json({ error: 'نوع مطلب معتبر نیست.' });
        clauses.push('n.news_type = ?');
        values.push(type);
      }
      const categoryId = request.query.category ? idValue(request.query.category) : null;
      if (request.query.category && !categoryId) return response.status(400).json({ error: 'دسته‌بندی معتبر نیست.' });
      if (categoryId) { clauses.push('n.category_id = ?'); values.push(categoryId); }
      const domainId = request.query.domain ? idValue(request.query.domain) : null;
      if (request.query.domain && !domainId) return response.status(400).json({ error: 'حوزه معتبر نیست.' });
      if (domainId) { clauses.push('creator.domain_id = ?'); values.push(domainId); }
      const regionId = request.query.region ? idValue(request.query.region) : null;
      if (request.query.region && !regionId) return response.status(400).json({ error: 'منطقه معتبر نیست.' });
      if (regionId) {
        clauses.push('EXISTS (SELECT 1 FROM news_targets ntf WHERE ntf.news_id = n.id AND ntf.region_id = ?)');
        values.push(regionId);
      }
      const text = normalizeFa(request.query.text ?? '');
      if (text) { clauses.push('n.search_text LIKE ?'); values.push(`%${text}%`); }
      const scope = request.query.scope ?? (request.query.mine === '1' ? 'mine' : 'all');
      if (!['mine', 'all'].includes(scope)) return response.status(400).json({ error: 'محدودهٔ خبر معتبر نیست.' });
      if (scope === 'mine') { clauses.push('n.created_by = ?'); values.push(request.user.id); }
      // source=manual leaves out the automatic portal news (they are handled in the news-feed view)
      const source = request.query.source ?? 'all';
      if (!['all', 'manual', 'portal'].includes(source)) return response.status(400).json({ error: 'منبع خبر معتبر نیست.' });
      if (source === 'manual') clauses.push('n.source_url IS NULL');
      else if (source === 'portal') clauses.push('n.source_url IS NOT NULL');
      const requestedLimit = Number(request.query.limit ?? 20);
      const limit = Number.isInteger(requestedLimit) ? Math.max(1, Math.min(50, requestedLimit)) : 20;
      // Numbered pages (`page=N`, with a total) are what the admin panel uses; `cursor` keeps working for other clients.
      const paged = request.query.page !== undefined;
      const requestedPage = Number(request.query.page);
      if (paged && (!Number.isSafeInteger(requestedPage) || requestedPage < 1 || requestedPage > 100_000)) {
        return response.status(400).json({ error: 'شمارهٔ صفحه معتبر نیست.' });
      }
      let total = null;
      let pages = null;
      let page = null;
      if (paged) {
        const [countRows] = await pool.execute(
          `SELECT COUNT(*) AS total FROM news n JOIN users creator ON creator.id = n.created_by WHERE ${clauses.join(' AND ')}`,
          values,
        );
        total = Number(countRows[0].total);
        pages = Math.max(1, Math.ceil(total / limit));
        page = Math.min(requestedPage, pages);
      }
      const cursor = !paged && request.query.cursor ? cursorDecode(request.query.cursor) : null;
      if (!paged && request.query.cursor && !cursor) return response.status(400).json({ error: 'نشانگر صفحه معتبر نیست.' });
      if (cursor) {
        clauses.push(`(${SORT_AT_SQL} < ? OR (${SORT_AT_SQL} = ? AND n.id < ?))`);
        values.push(cursor.sortAt, cursor.sortAt, cursor.id);
      }
      values.push(paged ? limit : limit + 1);
      const [items] = await pool.execute(
        `SELECT n.id, n.title, n.summary, n.category_id, n.news_type, n.status, n.published_at, n.expires_at,
                n.is_pinned, n.audience, n.view_count, n.origin_region_id, n.publisher_name,
                n.publisher_unit, n.source_url, n.created_by, n.updated_at, ${SORT_AT_SQL} AS sort_at, r.name AS origin_region_name,
                r.type AS origin_region_type, c.name AS category_name,
                creator.role AS creator_role, creator.full_name AS creator_name, dom.name AS creator_domain_name,
                cover.stored_name AS cover_stored_name, cover.dominant_color AS cover_dominant_color
         FROM news n JOIN regions r ON r.id = n.origin_region_id
         JOIN users creator ON creator.id = n.created_by
         LEFT JOIN work_domains dom ON dom.id = creator.domain_id
         LEFT JOIN categories c ON c.id = n.category_id
         LEFT JOIN attachments cover ON cover.id = n.cover_attachment_id
         WHERE ${clauses.join(' AND ')}
         ORDER BY ${SORT_AT_SQL} DESC, n.id DESC LIMIT ?${paged ? ` OFFSET ${(page - 1) * limit}` : ''}`,
        values,
      );
      const hasMore = !paged && items.length > limit;
      if (hasMore) items.pop();
      let nextCursor = null;
      if (hasMore && items.length) nextCursor = cursorEncode(items.at(-1));
      if (items.length) {
        const ids = items.map((item) => item.id);
        const placeholders = ids.map(() => '?').join(', ');
        const [targets] = await pool.execute(
          `SELECT nt.news_id, r.id, r.name, r.type FROM news_targets nt
           JOIN regions r ON r.id = nt.region_id WHERE nt.news_id IN (${placeholders})
           ORDER BY r.sort_order, r.id`,
          ids,
        );
        const grouped = new Map();
        for (const target of targets) {
          if (!grouped.has(target.news_id)) grouped.set(target.news_id, []);
          grouped.get(target.news_id).push(target);
        }
        for (const item of items) item.targets = grouped.get(item.id) ?? [];
      }
      // The list shows the «مهم» / «فوری» buttons only while the 72-hour window is open (see flag-expiry.js).
      const listedAt = clock();
      for (const item of items) item.flags_expired = flagsExpiredFor(item, listedAt);
      return response.json(paged ? { items, page, pages, total, limit } : { items, next_cursor: nextCursor });
    } catch (error) {
      return next(error);
    }
  });

  // Which of these news may the signed-in user edit? The public reader asks for the cards on screen to show an
  // "edit" button on exactly those (same rule as the panel: canEditNews). Unknown, deleted or foreign ids are just left out.
  router.get('/editable', async (request, response, next) => {
    try {
      const ids = [...new Set(String(request.query.ids ?? '').split(',').map(idValue).filter(Boolean))].slice(0, 100);
      if (!ids.length) return response.json({ ids: [] });
      const [rows, regions] = await Promise.all([
        pool.query(
          `SELECT n.id, n.created_by, n.source_url, n.is_pinned, n.status, n.published_at, creator.role AS created_by_role, creator.region_id AS created_by_region_id
           FROM news n JOIN users creator ON creator.id = n.created_by
           WHERE n.deleted_at IS NULL AND n.id IN (${ids.map(() => '?').join(', ')})`,
          ids,
        ).then(([result]) => result),
        loadRegions(pool),
      ]);
      const allowed = rows.filter((news) => canEditNews(request.user, news, { regions }));
      // for each of them: is it important now, and is it too late to change that (72 hours after publishing)? The page draws the star from this.
      const flags = Object.fromEntries(allowed.map((news) => [Number(news.id), { pinned: Boolean(news.is_pinned), expired: news.status === 'published' && flagsHaveExpired(news.published_at, clock()) }]));
      return response.json({ ids: allowed.map((news) => Number(news.id)), flags });
    } catch (error) {
      return next(error);
    }
  });

  router.post('/', async (request, response, next) => {
    const content = cleanTitleAndContent(request.body ?? {});
    if (!content) return response.status(400).json({ error: 'عنوان یا متن خبر معتبر نیست.' });
    if (request.body?.status && request.body.status !== 'draft') return response.status(400).json({ error: 'خبر را پس از ذخیره از مسیر انتشار منتشر کنید.' });
    let categoryId = request.body?.category_id == null ? null : idValue(request.body.category_id);
    // The quick form sends no category: the default one is used (and created when missing).
    const wantsDefaultCategory = request.body?.default_category === true && request.body?.category_id == null;
    if (!categoryId && !wantsDefaultCategory) return response.status(400).json({ error: 'انتخاب دسته‌بندی الزامی است.' });
    const newsType = request.body?.news_type ?? 'news';
    if (!NEWS_TYPES.has(newsType)) return response.status(400).json({ error: 'نوع مطلب باید «خبر» یا «اطلاعیه» باشد.' });
    const audience = request.body?.audience ?? 'public';
    if (!AUDIENCES.includes(audience)) return response.status(400).json({ error: 'مخاطب خبر باید «عموم» یا «فقط همکاران» باشد.' });
    try {
      const regions = await loadRegions(pool);
      const targets = await validateTargets(pool, request.user, request.body?.targets ?? [], regions);
      if (!targets) return response.status(403).json({ error: 'یک یا چند مقصد انتشار مجاز نیست.' });
      let categoryCreated = false;
      if (wantsDefaultCategory) ({ id: categoryId, created: categoryCreated } = await ensureDefaultCategory(pool));
      if (categoryId) {
        const [categories] = await pool.execute('SELECT id FROM categories WHERE id = ? AND is_active = 1', [categoryId]);
        if (!categories.length) return response.status(400).json({ error: 'دسته‌بندی فعال پیدا نشد.' });
      }
      const connection = await pool.getConnection();
      let newsId;
      try {
        await connection.beginTransaction();
        const [result] = await connection.execute(
          `INSERT INTO news (title, summary, body_html, search_text, category_id, news_type, audience, origin_region_id, created_by, updated_by)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [content.title, content.summary, content.body_html, content.search_text, categoryId, newsType, audience, request.user.region_id, request.user.id, request.user.id],
        );
        newsId = result.insertId;
        await updateNewsTargets(connection, newsId, targets);
        await syncCityTags(connection, newsId);
        await auditNews(connection, request.user.id, 'news.create', newsId, request, { target_ids: targets.map((target) => target.id) });
        await connection.commit();
      } catch (error) {
        await connection.rollback();
        throw error;
      } finally {
        connection.release();
      }
      appEvents.emit('news.changed', { id: Number(newsId) });
      return response.status(201).json({ id: newsId, status: 'draft', category_id: categoryId, category_created: categoryCreated });
    } catch (error) {
      return next(error);
    }
  });

  // Who a news may be handed to: active users of the country level (central PR and its domain users) and of the
  // province level (province admins and their domain users). The main admin and system accounts are never offered.
  router.get('/assignees', async (request, response, next) => {
    if (!canAssignNews(request.user, {})) return response.status(403).json({ error: 'اختصاص خبر فقط برای مدیر ارشد است.' });
    try {
      const [rows] = await pool.query(
        `SELECT u.id, u.full_name, u.username, u.role, u.region_id, r.type AS region_type, r.name AS region_name,
                d.name AS domain_name
         FROM users u JOIN regions r ON r.id = u.region_id
         LEFT JOIN work_domains d ON d.id = u.domain_id
         WHERE u.is_active = 1 AND u.is_system = 0 AND u.role <> 'super_admin' AND r.type IN ('country', 'province')
         ORDER BY r.type = 'country' DESC, r.sort_order, r.name, u.role = 'domain_user', u.full_name`,
      );
      return response.json({
        users: rows.map((row) => ({
          id: Number(row.id), full_name: row.full_name, username: row.username, role: row.role,
          region_id: Number(row.region_id), region_type: row.region_type, region_name: row.region_name,
          domain_name: row.domain_name ?? null,
        })),
      });
    } catch (error) {
      return next(error);
    }
  });

  // Hand a news to another author: the news (and its edit rights) become theirs, with their unit as its origin.
  // Targets and attachments stay as they were; a published news also gets the new author's name and unit as its publisher line.
  router.post('/:id/assign', async (request, response, next) => {
    const id = idValue(request.params.id);
    const userId = idValue(request.body?.user_id);
    if (!id) return response.status(400).json({ error: 'شناسهٔ خبر معتبر نیست.' });
    if (!userId) return response.status(400).json({ error: 'کاربر مقصد را انتخاب کنید.' });
    try {
      const context = await getPolicyNews(pool, request.user, id);
      if (!context?.canView) return response.status(404).json({ error: 'خبر پیدا نشد.' });
      if (!canAssignNews(request.user, context.news)) {
        return response.status(403).json({ error: context.news.source_url ? 'خبر خودکار پورتال نویسنده ندارد و قابل اختصاص نیست.' : 'اختصاص خبر فقط برای مدیر ارشد است.' });
      }
      if (Number(context.news.created_by) === userId) return response.status(409).json({ error: 'این کاربر هم‌اکنون نویسندهٔ خبر است.' });
      const [targets] = await pool.execute(
        `SELECT u.id, u.full_name, u.region_id, u.is_active, u.is_system, u.role, r.type AS region_type
         FROM users u JOIN regions r ON r.id = u.region_id WHERE u.id = ? LIMIT 1`,
        [userId],
      );
      const target = targets[0];
      if (!target || !target.is_active || target.is_system || target.role === 'super_admin' || !['country', 'province'].includes(target.region_type)) {
        return response.status(400).json({ error: 'خبر فقط به کاربران فعال سطح کشور یا ستاد اختصاص داده می‌شود.' });
      }
      const connection = await pool.getConnection();
      try {
        await connection.beginTransaction();
        if (context.news.published_by_user_id == null) {
          // Never published yet: the publisher line is written at the first publication, by whoever publishes.
          await connection.execute(
            'UPDATE news SET created_by = ?, origin_region_id = ?, updated_by = ? WHERE id = ? AND deleted_at IS NULL',
            [target.id, target.region_id, request.user.id, id],
          );
        } else {
          // Already published: the printed publisher line (feed card and news page) becomes the new author's name and unit too.
          const targetRegion = context.regions.find((region) => Number(region.id) === Number(target.region_id));
          await connection.execute(
            `UPDATE news SET created_by = ?, origin_region_id = ?, published_by_user_id = ?,
               publisher_name = ?, publisher_unit = ?, updated_by = ?
             WHERE id = ? AND deleted_at IS NULL`,
            [target.id, target.region_id, target.id, target.full_name, publisherUnit(target.role, targetRegion), request.user.id, id],
          );
        }
        await syncCityTags(connection, id);
        await auditNews(connection, request.user.id, 'news.assign', id, request, {
          from_user_id: Number(context.news.created_by), to_user_id: Number(target.id),
          from_region_id: Number(context.news.origin_region_id), to_region_id: Number(target.region_id),
        });
        await connection.commit();
      } catch (error) {
        await connection.rollback();
        throw error;
      } finally {
        connection.release();
      }
      appEvents.emit('news.changed', { id: Number(id) });
      return response.json({ ok: true, user_id: Number(target.id), full_name: target.full_name });
    } catch (error) {
      return next(error);
    }
  });

  router.get('/:id', async (request, response, next) => {
    const id = idValue(request.params.id);
    if (!id) return response.status(400).json({ error: 'شناسهٔ خبر معتبر نیست.' });
    try {
      const context = await getPolicyNews(pool, request.user, id);
      if (!context?.canView) return response.status(404).json({ error: 'خبر پیدا نشد.' });
      const [attachments] = await pool.execute(
        `SELECT id, kind, original_name, stored_name, mime, size_bytes, width, height, dominant_color, created_at
         FROM attachments WHERE news_id = ? ORDER BY id`,
        [id],
      );
      const news = { ...context.news };
      delete news._regions;
      news.body_html = sanitizeBodyHtml(news.body_html, { brand: true });
      news.targets = await loadTargets(pool, id);
      const [cityTags] = await pool.execute(
        `SELECT r.id, r.name FROM news_city_tags tag JOIN regions r ON r.id = tag.region_id WHERE tag.news_id = ? ORDER BY r.sort_order, r.id`,
        [id],
      );
      news.city_tags = cityTags.map((row) => ({ id: Number(row.id), name: row.name }));
      // Was this news announced by push (or is it waiting for its time)? The editor shows it next to the «ارسال اعلان» switch.
      const [pushRows] = await pool.execute('SELECT state, reason, sent_at, recipients, delivered FROM news_push WHERE news_id = ? LIMIT 1', [id]);
      news.push = pushRows[0]
        ? { state: pushRows[0].state, reason: pushRows[0].reason, sent_at: pushRows[0].sent_at, recipients: Number(pushRows[0].recipients), delivered: Number(pushRows[0].delivered) }
        : null;
      news.attachments = attachments.map((attachment) => ({
        ...attachment,
        ...(attachment.kind === 'file' ? { url: `/files/${attachment.id}` } : {
          src: `/media/${attachment.stored_name}-800.webp`,
          srcset: [400, 800, 1280].map((width) => `/media/${attachment.stored_name}-${width}.webp ${width}w`).join(', '),
        }),
      }));
      news.can_edit = context.canEdit;
      // «مهم» و «فوری» بعد از ۷۲ ساعت از انتشار دیگر قابل تغییر نیستند؛ ویرایش درجا با این نشانه آن دو گزینه را نشان نمی‌دهد.
      news.flags_expired = news.status === 'published' && flagsHaveExpired(news.published_at, clock());
      return response.json({ item: news });
    } catch (error) {
      return next(error);
    }
  });

  router.put('/:id', async (request, response, next) => {
    const id = idValue(request.params.id);
    if (!id) return response.status(400).json({ error: 'شناسهٔ خبر معتبر نیست.' });
    try {
      const context = await getPolicyNews(pool, request.user, id);
      if (!context?.canView) return response.status(404).json({ error: 'خبر پیدا نشد.' });
      if (!context.canEdit) return response.status(403).json({ error: 'اجازهٔ ویرایش این خبر را ندارید.' });
      const content = cleanTitleAndContent({
        title: request.body?.title ?? context.news.title,
        summary: request.body?.summary ?? context.news.summary,
        body_html: request.body?.body_html ?? context.news.body_html,
      });
      if (!content) return response.status(400).json({ error: 'عنوان یا متن خبر معتبر نیست.' });
      const categoryId = request.body?.category_id === undefined ? context.news.category_id : request.body.category_id == null ? null : idValue(request.body.category_id);
      if (!categoryId) return response.status(400).json({ error: 'انتخاب دسته‌بندی الزامی است.' });
      // A category that was deactivated after this news was written may stay on it; only a *change* needs an active one.
      if (categoryId && Number(categoryId) !== Number(context.news.category_id)) {
        const [categories] = await pool.execute('SELECT id FROM categories WHERE id = ? AND is_active = 1', [categoryId]);
        if (!categories.length) return response.status(400).json({ error: 'دسته‌بندی فعال پیدا نشد.' });
      }
      const newsType = request.body?.news_type === undefined ? context.news.news_type : request.body.news_type;
      if (!NEWS_TYPES.has(newsType)) return response.status(400).json({ error: 'نوع مطلب باید «خبر» یا «اطلاعیه» باشد.' });
      const audience = request.body?.audience === undefined ? (context.news.audience ?? 'public') : request.body.audience;
      if (!AUDIENCES.includes(audience)) return response.status(400).json({ error: 'مخاطب خبر باید «عموم» یا «فقط همکاران» باشد.' });
      // A news that came from the portal feed is always public (it is the university's own public article).
      if (audience === 'staff' && context.news.source_hash) return response.status(400).json({ error: 'خبر دریافت‌شده از پورتال را نمی‌توان «فقط همکاران» کرد.' });
      let targets = null;
      if (request.body?.targets !== undefined) {
        const existingTargets = await loadTargets(pool, id);
        targets = await validateTargets(pool, request.user, request.body.targets, context.regions, existingTargets.map((target) => target.id));
        if (!targets) return response.status(403).json({ error: 'یک یا چند مقصد انتشار مجاز نیست.' });
      }
      const expiresAt = request.body?.expires_at === undefined ? context.news.expires_at : parseDate(request.body.expires_at);
      if (expiresAt === undefined) return response.status(400).json({ error: 'زمان انقضا باید تاریخ UTC معتبر باشد.' });
      const connection = await pool.getConnection();
      try {
        await connection.beginTransaction();
        await connection.execute(
          `UPDATE news SET title = ?, summary = ?, body_html = ?, search_text = ?, category_id = ?, news_type = ?, audience = ?, expires_at = ?, updated_by = ?
           WHERE id = ? AND deleted_at IS NULL`,
          [content.title, content.summary, content.body_html, content.search_text, categoryId, newsType, audience, expiresAt, request.user.id, id],
        );
        if (targets) await updateNewsTargets(connection, id, targets);
        await syncCityTags(connection, id);
        const changes = { ...(targets ? { target_ids: targets.map((target) => target.id) } : {}), ...(audience !== (context.news.audience ?? 'public') ? { audience } : {}) };
        await auditNews(connection, request.user.id, 'news.update', id, request, Object.keys(changes).length ? changes : null);
        await connection.commit();
      } catch (error) {
        await connection.rollback();
        throw error;
      } finally {
        connection.release();
      }
      appEvents.emit('news.changed', { id: Number(id) });
      return response.json({ ok: true });
    } catch (error) {
      return next(error);
    }
  });

  router.delete('/:id', async (request, response, next) => {
    const id = idValue(request.params.id);
    if (!id) return response.status(400).json({ error: 'شناسهٔ خبر معتبر نیست.' });
    try {
      const context = await getPolicyNews(pool, request.user, id);
      if (!context?.canView) return response.status(404).json({ error: 'خبر پیدا نشد.' });
      if (!canDeleteNews(request.user, context.news, { regions: context.regions })) {
        return response.status(403).json({ error: 'اجازهٔ حذف این خبر را ندارید.' });
      }
      const connection = await pool.getConnection();
      try {
        await connection.beginTransaction();
        await connection.execute('UPDATE news SET deleted_at = UTC_TIMESTAMP(), updated_by = ? WHERE id = ?', [request.user.id, id]);
        await auditNews(connection, request.user.id, 'news.delete', id, request);
        await connection.commit();
      } catch (error) {
        await connection.rollback();
        throw error;
      } finally {
        connection.release();
      }
      appEvents.emit('news.changed', { id: Number(id) });
      return response.json({ ok: true });
    } catch (error) {
      return next(error);
    }
  });

  router.post('/:id/publish', async (request, response, next) => {
    const id = idValue(request.params.id);
    if (!id) return response.status(400).json({ error: 'شناسهٔ خبر معتبر نیست.' });
    try {
      const context = await getPolicyNews(pool, request.user, id);
      if (!context?.canView) return response.status(404).json({ error: 'خبر پیدا نشد.' });
      if (!context.canEdit) return response.status(403).json({ error: 'اجازهٔ انتشار این خبر را ندارید.' });
      const targets = await loadTargets(pool, id);
      if (!targets.length) {
        return response.status(400).json({ error: 'برای انتشار باید دست‌کم یک مقصد مجاز انتخاب کنید.' });
      }
      const publishedAt = request.body?.published_at === undefined ? new Date(clock()) : parseDate(request.body.published_at);
      const expiresAt = request.body?.expires_at === undefined ? context.news.expires_at : parseDate(request.body.expires_at);
      if (!publishedAt || expiresAt === undefined || (expiresAt && expiresAt <= publishedAt)) {
        return response.status(400).json({ error: 'زمان انتشار یا انقضا معتبر نیست.' });
      }
      const scheduled = publishedAt.getTime() > clock();
      const status = scheduled ? 'scheduled' : 'published';
      const origin = context.regions.find((region) => Number(region.id) === Number(context.news.origin_region_id));
      const unit = publisherUnit(context.news.created_by_role, origin);
      const firstPublish = context.news.published_by_user_id == null;
      const publisherName = firstPublish ? request.user.full_name : context.news.publisher_name;
      const publisherUnitSnapshot = firstPublish ? unit : context.news.publisher_unit;
      const connection = await pool.getConnection();
      try {
        await connection.beginTransaction();
        await connection.execute(
          `UPDATE news SET status = ?, published_at = ?, expires_at = ?,
             published_by_user_id = COALESCE(published_by_user_id, ?),
             publisher_name = ?, publisher_unit = ?, updated_by = ?
           WHERE id = ? AND deleted_at IS NULL`,
          [status, publishedAt, expiresAt, request.user.id, publisherName, publisherUnitSnapshot, request.user.id, id],
        );
        await auditNews(connection, request.user.id, scheduled ? 'news.schedule' : 'news.publish', id, request, { published_at: publishedAt.toISOString(), expires_at: expiresAt?.toISOString() ?? null });
        await connection.commit();
      } catch (error) {
        await connection.rollback();
        throw error;
      } finally {
        connection.release();
      }
      if (!scheduled) emitNewsPublished(appEvents, id);
      appEvents.emit('news.changed', { id: Number(id) });
      return response.json({ ok: true, status, published_at: publishedAt.toISOString() });
    } catch (error) {
      return next(error);
    }
  });

  router.post('/:id/unpublish', async (request, response, next) => {
    const id = idValue(request.params.id);
    if (!id) return response.status(400).json({ error: 'شناسهٔ خبر معتبر نیست.' });
    try {
      const context = await getPolicyNews(pool, request.user, id);
      if (!context?.canView) return response.status(404).json({ error: 'خبر پیدا نشد.' });
      if (!context.canEdit) return response.status(403).json({ error: 'اجازهٔ لغو انتشار این خبر را ندارید.' });
      const connection = await pool.getConnection();
      try {
        await connection.beginTransaction();
        await connection.execute("UPDATE news SET status = 'draft', updated_by = ? WHERE id = ?", [request.user.id, id]);
        await auditNews(connection, request.user.id, 'news.unpublish', id, request);
        await connection.commit();
      } catch (error) {
        await connection.rollback();
        throw error;
      } finally {
        connection.release();
      }
      appEvents.emit('news.changed', { id: Number(id) });
      return response.json({ ok: true });
    } catch (error) {
      return next(error);
    }
  });

  // «مهم» تنها نشانهٔ ویژهٔ خبر است: بدون بدنه برعکس می‌کند، با {enabled} مقدار را می‌گذارد.
  {
    const flag = 'pin';
    router.post(`/:id/${flag}`, async (request, response, next) => {
      const id = idValue(request.params.id);
      if (!id) return response.status(400).json({ error: 'شناسهٔ خبر معتبر نیست.' });
      const field = 'is_pinned';
      try {
        const context = await getPolicyNews(pool, request.user, id);
        if (!context?.canView) return response.status(404).json({ error: 'خبر پیدا نشد.' });
        if (!context.canEdit) return response.status(403).json({ error: 'اجازهٔ تغییر وضعیت این خبر را ندارید.' });
        const enabled = request.body?.enabled === undefined ? !Boolean(context.news[field]) : request.body.enabled;
        if (typeof enabled !== 'boolean') return response.status(400).json({ error: 'مقدار باید درست یا نادرست باشد.' });
        if (enabled && context.news.status === 'published' && flagsHaveExpired(context.news.published_at, clock())) {
          return response.status(400).json({ error: `خبر مهم فقط تا ${FLAG_LIFETIME_HOURS} ساعت پس از انتشار ممکن است؛ این خبر قدیمی‌تر است.` });
        }
        const connection = await pool.getConnection();
        try {
          await connection.beginTransaction();
          await connection.execute(`UPDATE news SET ${field} = ?, updated_by = ? WHERE id = ?`, [enabled ? 1 : 0, request.user.id, id]);
          await auditNews(connection, request.user.id, `news.${flag}`, id, request, { enabled });
          await connection.commit();
        } catch (error) {
          await connection.rollback();
          throw error;
        } finally {
          connection.release();
        }
        appEvents.emit('news.changed', { id: Number(id) });
        return response.json({ ok: true, enabled });
      } catch (error) {
        return next(error);
      }
    });
  }

  // «ارسال اعلان»: a switch of its own (not a second «mark» of the news). Without a body it is flipped, with {enabled} it is set.
  // It only means something for a public, manual news, and it is read once, when the news is published.
  router.post('/:id/push', async (request, response, next) => {
    const id = idValue(request.params.id);
    if (!id) return response.status(400).json({ error: 'شناسهٔ خبر معتبر نیست.' });
    try {
      const context = await getPolicyNews(pool, request.user, id);
      if (!context?.canView) return response.status(404).json({ error: 'خبر پیدا نشد.' });
      if (!context.canEdit) return response.status(403).json({ error: 'اجازهٔ تغییر وضعیت این خبر را ندارید.' });
      const enabled = request.body?.enabled === undefined ? !Boolean(context.news.push_requested) : request.body.enabled;
      if (typeof enabled !== 'boolean') return response.status(400).json({ error: 'مقدار باید درست یا نادرست باشد.' });
      if (enabled && context.news.audience !== 'public') return response.status(400).json({ error: 'خبر «فقط همکاران» اعلان نمی‌شود.' });
      if (enabled && (context.news.source_url || context.news.source_hash)) return response.status(400).json({ error: 'خبر خودکار پورتال اعلان نمی‌شود.' });
      const connection = await pool.getConnection();
      try {
        await connection.beginTransaction();
        await connection.execute('UPDATE news SET push_requested = ?, updated_by = ? WHERE id = ?', [enabled ? 1 : 0, request.user.id, id]);
        await auditNews(connection, request.user.id, 'news.push_request', id, request, { enabled });
        await connection.commit();
      } catch (error) {
        await connection.rollback();
        throw error;
      } finally {
        connection.release();
      }
      appEvents.emit('news.changed', { id: Number(id) });
      return response.json({ ok: true, enabled });
    } catch (error) {
      return next(error);
    }
  });

  router.use(createNewsAttachmentRouter({ pool, uploadRoot }));

  router.use((error, request, response, next) => {
    console.error(`News management request failed: ${error.message}`);
    if (response.headersSent) return next(error);
    return response.status(500).json({ error: 'خطای داخلی رخ داد.' });
  });

  return router;
}
