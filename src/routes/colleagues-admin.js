import express from 'express';
import { COLLEAGUE_CSV_MAX_CHARS, parseColleagueCsv } from '../lib/colleague-csv.js';
import { manageableRegions } from '../lib/colleague.js';

// فهرست همکاران و درخواست‌های همکاری (پنل مدیران). هر مدیر فقط محل‌های خودش را می‌بیند و تغییر می‌دهد (manageableRegions):
// فقط مدیر مرکز دانشگاهی (آخرین حلقهٔ ساختار)، و فقط برای مرکز خودش. شمارهٔ کامل فقط برای همین مدیرها نمایش داده می‌شود؛
// در گزارش رویدادها فقط تعداد نوشته می‌شود، هرگز شماره.
const PAGE_SIZE = 30;
const ROLES = new Set(['city_admin']);
const STATUSES = new Set(['active', 'left', 'removed']);
const MESSAGE = Object.freeze({
  region: 'محل انتخاب‌شده معتبر نیست یا اجازهٔ مدیریت آن را ندارید.',
  notFound: 'این مورد پیدا نشد.',
  csv: 'متن فایل CSV را بفرستید.',
  taken: 'این شماره در محل دیگری ثبت شده است.',
});

const audit = (connection, userId, action, entityId, request, meta = null) => connection.execute(
  'INSERT INTO audit_log (user_id, action, entity, entity_id, meta, ip) VALUES (?, ?, ?, ?, ?, ?)',
  [userId, action, 'colleague', entityId, meta ? JSON.stringify(meta) : null, request.ip ?? null],
);

const memberView = (row) => ({
  id: Number(row.id), phone: row.phone, first_name: row.first_name, last_name: row.last_name, position: row.position ?? null,
  region_id: Number(row.region_id), region_name: row.region_name, status: row.status, changed_at: new Date(row.status_changed_at).toISOString(),
});
const requestView = (row) => ({
  id: Number(row.id), phone: row.phone, first_name: row.first_name, last_name: row.last_name, position: row.position ?? null,
  region_id: Number(row.region_id), region_name: row.region_name, status: row.status, reason: row.reason ?? null, created_at: new Date(row.created_at).toISOString(),
});

// An internal news a person saved must not stay in their saved list after they stop being a colleague.
export async function purgeInternalBookmarks(connection, phone) {
  await connection.execute(
    `DELETE b FROM reader_bookmarks b JOIN news n ON n.id = b.news_id JOIN reader_users u ON u.id = b.user_id
     WHERE u.phone = ? AND n.audience = 'staff'`,
    [phone],
  );
}

export function createColleagueAdminRouter({ pool, clock = Date.now }) {
  const router = express.Router();
  router.use((request, response, next) => {
    if (!ROLES.has(request.user?.role)) return response.status(403).json({ error: 'این بخش فقط برای مدیر مرکز دانشگاهی فعال است.' });
    return next();
  });

  const idsOf = (regions) => regions.map((region) => region.id);

  router.get('/regions', async (request, response, next) => {
    try {
      return response.json({ regions: await manageableRegions(pool, request.user) });
    } catch (error) { return next(error); }
  });

  router.get('/', async (request, response, next) => {
    try {
      const regions = await manageableRegions(pool, request.user);
      const allowed = idsOf(regions);
      if (!allowed.length) return response.json({ items: [], total: 0, page: 1, page_size: PAGE_SIZE, pending: 0 });
      const regionId = Number(request.query.region_id);
      const scope = Number.isSafeInteger(regionId) && allowed.includes(regionId) ? [regionId] : allowed;
      const clauses = [`m.region_id IN (${scope.map(() => '?').join(', ')})`];
      const values = [...scope];
      const status = String(request.query.status ?? '');
      if (STATUSES.has(status)) { clauses.push('m.status = ?'); values.push(status); }
      const q = String(request.query.q ?? '').trim().slice(0, 60);
      if (q) {
        const like = `%${q.replace(/[\\%_]/g, '\\$&')}%`;
        clauses.push('(m.first_name LIKE ? OR m.last_name LIKE ? OR m.phone LIKE ?)');
        values.push(like, like, like);
      }
      const page = Math.max(1, Math.min(10_000, Number.parseInt(request.query.page, 10) || 1));
      const where = clauses.join(' AND ');
      const [[count]] = await pool.execute(`SELECT COUNT(*) AS n FROM colleague_members m WHERE ${where}`, values);
      const [rows] = await pool.execute(
        `SELECT m.id, m.phone, m.first_name, m.last_name, m.position, m.region_id, r.name AS region_name, m.status, m.status_changed_at
         FROM colleague_members m JOIN regions r ON r.id = m.region_id WHERE ${where}
         ORDER BY m.id DESC LIMIT ${PAGE_SIZE} OFFSET ${(page - 1) * PAGE_SIZE}`,
        values,
      );
      const [[pending]] = await pool.execute(
        `SELECT COUNT(*) AS n FROM colleague_requests WHERE status = 'pending' AND region_id IN (${allowed.map(() => '?').join(', ')})`,
        allowed,
      );
      response.setHeader('Cache-Control', 'no-store');
      return response.json({ items: rows.map(memberView), total: Number(count.n), page, page_size: PAGE_SIZE, pending: Number(pending.n) });
    } catch (error) { return next(error); }
  });

  // Upload of the list: `commit: false` only checks and reports (the preview), `commit: true` writes. Both give the same report.
  router.post('/import', async (request, response, next) => {
    try {
      const regions = await manageableRegions(pool, request.user);
      // the list belongs to the manager's own center: no choice of place (a sent one must be exactly that center)
      const regionId = Number(request.body?.region_id ?? request.user.region_id);
      if (!Number.isSafeInteger(regionId) || !idsOf(regions).includes(regionId)) return response.status(400).json({ error: MESSAGE.region });
      const csv = request.body?.csv;
      if (typeof csv !== 'string' || !csv.trim()) return response.status(400).json({ error: MESSAGE.csv });
      if (csv.length > COLLEAGUE_CSV_MAX_CHARS) return response.status(413).json({ error: 'فایل بزرگ‌تر از حد مجاز است.' });
      const parsed = parseColleagueCsv(csv);
      const phones = parsed.rows.map((row) => row.phone);
      const existing = new Map();
      if (phones.length) {
        const [found] = await pool.query(
          'SELECT m.phone, m.region_id, m.status, r.name AS region_name FROM colleague_members m JOIN regions r ON r.id = m.region_id WHERE m.phone IN (?)',
          [phones],
        );
        for (const row of found) existing.set(row.phone, row);
      }
      const fresh = [];
      const report = { new: 0, duplicate: 0, left: 0, removed: 0, elsewhere: 0, invalid: parsed.problems.length };
      const issues = parsed.problems.map((problem) => ({ line: problem.line, reason: problem.reason }));
      for (const row of parsed.rows) {
        const found = existing.get(row.phone);
        if (!found) { fresh.push(row); report.new += 1; continue; }
        if (Number(found.region_id) !== regionId) {
          report.elsewhere += 1;
          issues.push({ line: row.line, reason: `این شماره قبلاً در «${found.region_name}» ثبت شده است؛ جابه‌جایی با مدیر ارشد یا مدیر همان محل است.` });
        } else if (found.status === 'active') report.duplicate += 1;
        else {
          report[found.status] += 1;
          issues.push({ line: row.line, reason: found.status === 'left' ? 'این همکار خودش کانال را ترک کرده؛ خودش می‌تواند دوباره بپیوندد.' : 'این همکار اخراج شده؛ برای بازگرداندن از فهرست اعضا استفاده کنید.' });
        }
      }
      const commit = request.body?.commit === true;
      if (commit && fresh.length) {
        const connection = await pool.getConnection();
        try {
          await connection.beginTransaction();
          const now = new Date(clock());
          await connection.query(
            'INSERT IGNORE INTO colleague_members (phone, first_name, last_name, position, region_id, status, added_by, status_changed_at) VALUES ?',
            [fresh.map((row) => [row.phone, row.first_name, row.last_name, row.position, regionId, 'active', request.user.id, now])],
          );
          // whoever had asked to join and is now in the list does not need an answer any more
          await connection.query(
            "UPDATE colleague_requests SET status = 'approved', decided_by = ?, decided_at = ? WHERE status = 'pending' AND phone IN (?)",
            [request.user.id, now, fresh.map((row) => row.phone)],
          );
          await audit(connection, request.user.id, 'colleague.import', regionId, request, { ...report });
          await connection.commit();
        } catch (error) {
          await connection.rollback();
          throw error;
        } finally {
          connection.release();
        }
      }
      response.setHeader('Cache-Control', 'no-store');
      return response.json({ ok: true, committed: commit, total: parsed.total, report, issues: issues.sort((a, b) => a.line - b.line).slice(0, 200) });
    } catch (error) { return next(error); }
  });

  async function loadMember(request, id) {
    const regions = await manageableRegions(pool, request.user);
    const [rows] = await pool.execute('SELECT id, phone, region_id, status FROM colleague_members WHERE id = ?', [id]);
    const member = rows[0];
    return member && idsOf(regions).includes(Number(member.region_id)) ? member : null;
  }
  const memberId = (request) => { const id = Number(request.params.id); return Number.isSafeInteger(id) && id > 0 ? id : 0; };

  // Kicking out: access ends at once (it is read from this table on every request), and the internal news they saved are removed from their list.
  router.post('/:id/kick', async (request, response, next) => {
    try {
      const member = await loadMember(request, memberId(request));
      if (!member) return response.status(404).json({ error: MESSAGE.notFound });
      const connection = await pool.getConnection();
      try {
        await connection.beginTransaction();
        await connection.execute("UPDATE colleague_members SET status = 'removed', status_changed_at = ? WHERE id = ?", [new Date(clock()), member.id]);
        await purgeInternalBookmarks(connection, member.phone);
        await audit(connection, request.user.id, 'colleague.kick', member.id, request, { region_id: Number(member.region_id) });
        await connection.commit();
      } catch (error) { await connection.rollback(); throw error; } finally { connection.release(); }
      return response.json({ ok: true });
    } catch (error) { return next(error); }
  });

  router.post('/:id/restore', async (request, response, next) => {
    try {
      const member = await loadMember(request, memberId(request));
      if (!member) return response.status(404).json({ error: MESSAGE.notFound });
      await pool.execute("UPDATE colleague_members SET status = 'active', status_changed_at = ? WHERE id = ?", [new Date(clock()), member.id]);
      await audit(pool, request.user.id, 'colleague.restore', member.id, request, { region_id: Number(member.region_id) });
      return response.json({ ok: true });
    } catch (error) { return next(error); }
  });

  router.delete('/:id', async (request, response, next) => {
    try {
      const member = await loadMember(request, memberId(request));
      if (!member) return response.status(404).json({ error: MESSAGE.notFound });
      const connection = await pool.getConnection();
      try {
        await connection.beginTransaction();
        await connection.execute('DELETE FROM colleague_members WHERE id = ?', [member.id]);
        await purgeInternalBookmarks(connection, member.phone);
        await audit(connection, request.user.id, 'colleague.delete', member.id, request, { region_id: Number(member.region_id) });
        await connection.commit();
      } catch (error) { await connection.rollback(); throw error; } finally { connection.release(); }
      return response.json({ ok: true });
    } catch (error) { return next(error); }
  });

  // ---- درخواست‌ها ----
  router.get('/requests', async (request, response, next) => {
    try {
      const allowed = idsOf(await manageableRegions(pool, request.user));
      if (!allowed.length) return response.json({ items: [] });
      const status = ['pending', 'approved', 'rejected'].includes(request.query.status) ? request.query.status : 'pending';
      const [rows] = await pool.execute(
        `SELECT q.id, q.phone, q.first_name, q.last_name, q.position, q.region_id, r.name AS region_name, q.status, q.reason, q.created_at
         FROM colleague_requests q JOIN regions r ON r.id = q.region_id
         WHERE q.status = ? AND q.region_id IN (${allowed.map(() => '?').join(', ')}) ORDER BY q.id DESC LIMIT 100`,
        [status, ...allowed],
      );
      response.setHeader('Cache-Control', 'no-store');
      return response.json({ items: rows.map(requestView) });
    } catch (error) { return next(error); }
  });

  async function loadRequest(request) {
    const allowed = idsOf(await manageableRegions(pool, request.user));
    const [rows] = await pool.execute('SELECT id, phone, first_name, last_name, position, region_id, status FROM colleague_requests WHERE id = ?', [memberId(request)]);
    const found = rows[0];
    return found && allowed.includes(Number(found.region_id)) ? found : null;
  }

  router.post('/requests/:id/approve', async (request, response, next) => {
    try {
      const found = await loadRequest(request);
      if (!found || found.status !== 'pending') return response.status(404).json({ error: MESSAGE.notFound });
      const [members] = await pool.execute('SELECT id, region_id FROM colleague_members WHERE phone = ?', [found.phone]);
      if (members[0] && Number(members[0].region_id) !== Number(found.region_id)) return response.status(409).json({ error: MESSAGE.taken });
      const connection = await pool.getConnection();
      try {
        await connection.beginTransaction();
        const now = new Date(clock());
        if (members[0]) await connection.execute("UPDATE colleague_members SET status = 'active', status_changed_at = ? WHERE id = ?", [now, members[0].id]);
        else {
          await connection.execute(
            'INSERT INTO colleague_members (phone, first_name, last_name, position, region_id, status, added_by, status_changed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
            [found.phone, found.first_name, found.last_name, found.position, found.region_id, 'active', request.user.id, now],
          );
        }
        await connection.execute("UPDATE colleague_requests SET status = 'approved', decided_by = ?, decided_at = ? WHERE id = ?", [request.user.id, now, found.id]);
        // the list's name is the one that counts from now on
        await connection.execute('UPDATE reader_users SET first_name = ?, last_name = ? WHERE phone = ?', [found.first_name, found.last_name, found.phone]);
        await audit(connection, request.user.id, 'colleague.approve', found.id, request, { region_id: Number(found.region_id) });
        await connection.commit();
      } catch (error) { await connection.rollback(); throw error; } finally { connection.release(); }
      return response.json({ ok: true });
    } catch (error) { return next(error); }
  });

  router.post('/requests/:id/reject', async (request, response, next) => {
    try {
      const found = await loadRequest(request);
      if (!found || found.status !== 'pending') return response.status(404).json({ error: MESSAGE.notFound });
      const reason = typeof request.body?.reason === 'string' ? request.body.reason.trim().replace(/\s+/g, ' ').slice(0, 200) || null : null;
      await pool.execute("UPDATE colleague_requests SET status = 'rejected', reason = ?, decided_by = ?, decided_at = ? WHERE id = ?", [reason, request.user.id, new Date(clock()), found.id]);
      await audit(pool, request.user.id, 'colleague.reject', found.id, request, { region_id: Number(found.region_id) });
      return response.json({ ok: true });
    } catch (error) { return next(error); }
  });

  return router;
}
