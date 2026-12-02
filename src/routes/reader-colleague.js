import express from 'express';
import { memberRecord } from '../lib/colleague.js';
import { createRateLimiter } from '../lib/ratelimit.js';
import { purgeInternalBookmarks } from './colleagues-admin.js';

// The reader's side of the colleagues' channel (what a signed-in reader may do about their own membership). Everything here needs a
// reader session; the server decides on every call from the tables, nothing is taken from what the page believes.
export const REQUEST_COOLDOWN_MS = 7 * 24 * 60 * 60_000; // after a refusal the same number may ask again after a week
const MESSAGE = Object.freeze({
  signIn: 'ابتدا وارد حساب خود شوید.',
  staff: 'حساب مدیریتی همیشه همکار است و نیازی به این کار ندارد.',
  notListed: 'شمارهٔ شما در فهرست همکاران نیست.',
  removed: 'مدیر شما را از کانال خارج کرده است؛ فقط مدیر می‌تواند دوباره شما را اضافه کند.',
  already: 'شما همکار هستید.',
  pending: 'درخواست شما قبلاً ثبت شده و منتظر تأیید مدیر است.',
  cooldown: 'درخواست قبلی شما رد شده است؛ بعد از یک هفته می‌توانید دوباره درخواست بدهید.',
  region: 'مرکز دانشگاهی معتبر نیست.',
  position: 'سمت حداکثر ۱۲۰ نویسه باشد.',
  noRequest: 'درخواست بازی ندارید.',
});
const fail = (response, status, key, extra = {}) => response.status(status).json({ error: MESSAGE[key], code: key, ...extra });

// A request to join, made by a signed-in reader (also used by the signup form). Returns { ok: true } or { error: key, status }.
export async function createColleagueRequest(pool, reader, { regionId = null, position = null, now = Date.now() } = {}) {
  if (reader.staff) return { error: 'staff', status: 403 };
  const member = await memberRecord(pool, reader.phone);
  if (member?.status === 'active') return { error: 'already', status: 409 };
  if (member?.status === 'removed') return { error: 'removed', status: 403 };
  const [open] = await pool.execute("SELECT id FROM colleague_requests WHERE phone = ? AND status = 'pending' LIMIT 1", [reader.phone]);
  if (open[0]) return { error: 'pending', status: 409 };
  const [refused] = await pool.execute("SELECT decided_at FROM colleague_requests WHERE phone = ? AND status = 'rejected' ORDER BY id DESC LIMIT 1", [reader.phone]);
  if (refused[0]?.decided_at && now - new Date(refused[0].decided_at).getTime() < REQUEST_COOLDOWN_MS) return { error: 'cooldown', status: 429 };
  const region = Number(regionId ?? reader.unit_id);
  if (!Number.isSafeInteger(region) || region <= 0) return { error: 'region', status: 400 };
  const [exists] = await pool.execute('SELECT id FROM regions WHERE id = ?', [region]);
  if (!exists[0]) return { error: 'region', status: 400 };
  const cleaned = position == null ? null : String(position).trim().replace(/\s+/g, ' ');
  if (cleaned && cleaned.length > 120) return { error: 'position', status: 400 };
  await pool.execute(
    'INSERT INTO colleague_requests (phone, first_name, last_name, position, region_id, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [reader.phone, reader.first_name, reader.last_name, cleaned || null, region, 'pending', new Date(now)],
  );
  return { ok: true };
}

export function createReaderColleagueRouter({ pool, clock = Date.now, authenticate }) {
  const router = express.Router();
  const limit = createRateLimiter({ limit: 20, windowMs: 3_600_000, clock });
  router.use(authenticate, (request, response, next) => (request.reader ? next() : fail(response, 401, 'signIn')));

  // The state of the signed-in reader, for the profile page.
  router.get('/', async (request, response, next) => {
    try {
      response.setHeader('Cache-Control', 'no-store');
      if (request.reader.staff) return response.json({ state: 'staff' });
      const [rows] = await pool.execute(
        'SELECT m.status, r.name AS region_name FROM colleague_members m JOIN regions r ON r.id = m.region_id WHERE m.phone = ? LIMIT 1',
        [request.reader.phone],
      );
      if (rows[0]) return response.json({ state: rows[0].status === 'active' ? 'member' : rows[0].status, region_name: rows[0].region_name });
      const [latest] = await pool.execute(
        `SELECT q.status, q.decided_at, q.reason, r.name AS region_name FROM colleague_requests q JOIN regions r ON r.id = q.region_id
         WHERE q.phone = ? AND q.status IN ('pending', 'rejected') ORDER BY q.id DESC LIMIT 1`,
        [request.reader.phone],
      );
      const request_ = latest[0];
      if (request_?.status === 'pending') return response.json({ state: 'pending', region_name: request_.region_name });
      if (request_?.status === 'rejected') {
        const retryAt = new Date(request_.decided_at).getTime() + REQUEST_COOLDOWN_MS;
        return response.json({ state: 'rejected', region_name: request_.region_name, reason: request_.reason ?? null, can_retry: clock() >= retryAt });
      }
      return response.json({ state: 'none' });
    } catch (error) { return next(error); }
  });

  router.post('/request', limit, async (request, response, next) => {
    try {
      const result = await createColleagueRequest(pool, request.reader, { regionId: request.body?.region_id, position: request.body?.position, now: clock() });
      if (result.error) return fail(response, result.status, result.error);
      return response.status(201).json({ ok: true, state: 'pending' });
    } catch (error) { return next(error); }
  });

  router.delete('/request', async (request, response, next) => {
    try {
      if (request.reader.staff) return fail(response, 403, 'staff');
      const [done] = await pool.execute("UPDATE colleague_requests SET status = 'cancelled', decided_at = ? WHERE phone = ? AND status = 'pending'", [new Date(clock()), request.reader.phone]);
      if (!done.affectedRows) return fail(response, 404, 'noRequest');
      return response.json({ ok: true });
    } catch (error) { return next(error); }
  });

  // Leaving by one's own wish: the person stays in the list as «left» (so the next upload does not bring them back), and the internal
  // news they had saved are removed from their list. Nobody else is told anything.
  router.post('/leave', limit, async (request, response, next) => {
    try {
      if (request.reader.staff) return fail(response, 403, 'staff');
      const member = await memberRecord(pool, request.reader.phone);
      if (!member) return fail(response, 404, 'notListed');
      const connection = await pool.getConnection();
      try {
        await connection.beginTransaction();
        if (member.status === 'active') await connection.execute("UPDATE colleague_members SET status = 'left', status_changed_at = ? WHERE id = ?", [new Date(clock()), member.id]);
        await purgeInternalBookmarks(connection, request.reader.phone);
        await connection.commit();
      } catch (error) { await connection.rollback(); throw error; } finally { connection.release(); }
      return response.json({ ok: true, state: 'left' });
    } catch (error) { return next(error); }
  });

  router.post('/join', limit, async (request, response, next) => {
    try {
      if (request.reader.staff) return fail(response, 403, 'staff');
      const member = await memberRecord(pool, request.reader.phone);
      if (!member) return fail(response, 404, 'notListed');
      if (member.status === 'removed') return fail(response, 403, 'removed');
      if (member.status === 'left') await pool.execute("UPDATE colleague_members SET status = 'active', status_changed_at = ? WHERE id = ?", [new Date(clock()), member.id]);
      return response.json({ ok: true, state: 'member' });
    } catch (error) { return next(error); }
  });

  return router;
}
