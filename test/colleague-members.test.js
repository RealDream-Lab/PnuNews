import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { parseColleagueCsv } from '../src/lib/colleague-csv.js';
import { colleagueOrigins, manageableRegions } from '../src/lib/colleague.js';
import { createColleagueAdminRouter } from '../src/routes/colleagues-admin.js';
import { RECEIVE_SETTINGS, withReaderApp } from './helpers/reader-app.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const read = (relative) => readFileSync(`${root}${relative}`, 'utf8');
const PHONE = '+989121234567';

// ---------- the CSV ----------

test('CSV: phone, first name, last name, position; Persian digits, any common delimiter, a header in any order, a BOM, quotes', () => {
  const plain = parseColleagueCsv('09121234567,علی,رضایی\n۰۹۳۵۱۱۱۲۲۳۳;سارا;احمدی');
  assert.equal(plain.problems.length, 1, 'a file uses one delimiter: the second line has another');
  const semicolons = parseColleagueCsv('\uFEFFشماره;نام;نام خانوادگی;سمت\r\n۰۹۱۲۱۲۳۴۵۶۷;علی;رضایی;کارشناس آموزش\r\n+989351112233;"سارا";"احمدی"\r\n');
  assert.deepEqual(semicolons.rows, [
    { line: 2, phone: '+989121234567', first_name: 'علی', last_name: 'رضایی', position: 'کارشناس آموزش' },
    { line: 3, phone: '+989351112233', first_name: 'سارا', last_name: 'احمدی', position: null },
  ]);
  const reordered = parseColleagueCsv('نام خانوادگی,نام,موبایل\nرضایی,علی,09121234567');
  assert.deepEqual(reordered.rows.map((row) => [row.first_name, row.last_name, row.phone]), [['علی', 'رضایی', PHONE]]);
  const tabs = parseColleagueCsv('phone\tfirst_name\tlast_name\n09121234567\tAli\tRezaei');
  assert.equal(tabs.rows.length, 1);
  const quoted = parseColleagueCsv('09121234567,علی,رضایی,"کارشناس, آموزش"');
  assert.equal(quoted.rows[0].position, 'کارشناس, آموزش', 'a comma inside quotes stays inside the cell');
});

test('CSV: a header with the hamza of «شمارهٔ» or words we do not know is still a header; a first row with a mistyped number is not', () => {
  const hamza = parseColleagueCsv('شمارهٔ موبایل,نام,نام خانوادگی\n09121234567,علی,رضایی');
  assert.deepEqual([hamza.rows.length, hamza.problems.length], [1, 0]);
  const unknown = parseColleagueCsv('تلفن همراه کارمند,اسم,فامیل کامل\n09121234567,علی,رضایی');
  assert.deepEqual([unknown.rows.length, unknown.problems.length], [1, 0]);
  const typo = parseColleagueCsv('0912123456,علی,رضایی\n09121234567,سارا,احمدی');
  assert.deepEqual(typo.rows.map((row) => row.line), [2]);
  assert.deepEqual(typo.problems.map((problem) => problem.line), [1], 'a data row with a wrong number is reported, never swallowed as a header');
});

test('CSV: every bad line is named with its line number, and a number twice in the file is refused the second time', () => {
  const parsed = parseColleagueCsv('09121234567,علی,رضایی\n0912,علی,رضایی\n09351112233,,احمدی\n09351112233,سارا,\n09121234567,علی,رضایی\n09131112233,سارا,احمدی');
  assert.deepEqual(parsed.rows.map((row) => row.line), [1, 6]);
  assert.deepEqual(parsed.problems.map((problem) => problem.line), [2, 3, 4, 5]);
  assert.ok(parsed.problems.every((problem) => /[\u0600-\u06ff]/.test(problem.reason)), 'in Persian');
  assert.match(parsed.problems.at(-1).reason, /ردیف 1/);
  assert.equal(parseColleagueCsv('').rows.length, 0);
  assert.equal(parseColleagueCsv('   \n\n').problems[0].reason, 'فایل خالی است.');
  assert.equal(parseColleagueCsv('x'.repeat(400_001)).rows.length, 0);
  const many = Array.from({ length: 2001 }, (_, i) => `0912${String(1000000 + i).slice(1)},علی,رضایی`).join('\n');
  assert.match(parseColleagueCsv(many).problems[0].reason, /بیشتر از 2000/);
});

// ---------- the manager's panel ----------

function adminDb({ members = [], requests = [] } = {}) {
  const regions = [
    { id: 1, name: 'ایران', type: 'country', parent_id: null }, { id: 5, name: 'تهران', type: 'province', parent_id: 1 },
    { id: 51, name: 'تهران جنوب', type: 'city', parent_id: 5 }, { id: 52, name: 'ری', type: 'city', parent_id: 5 },
    { id: 6, name: 'فارس', type: 'province', parent_id: 1 }, { id: 61, name: 'شیراز', type: 'city', parent_id: 6 },
  ];
  const state = { members: members.map((m, i) => ({ id: i + 1, position: null, status: 'active', status_changed_at: new Date(0), ...m })), requests: requests.map((q, i) => ({ id: i + 1, position: null, status: 'pending', reason: null, created_at: new Date(0), ...q })), audit: [], purged: [], nextId: 100 };
  const run = async (sql, params = []) => {
    const t = sql.replace(/\s+/g, ' ').trim();
    if (/^SELECT id, name, type, parent_id FROM regions WHERE id = \?$/.test(t)) return [regions.filter((r) => r.id === params[0]).map((r) => ({ ...r })), []];
    if (/^SELECT COUNT\(\*\) AS n FROM colleague_members m WHERE/.test(t)) return [[{ n: state.members.filter((m) => params.includes(m.region_id)).length }], []];
    if (/^SELECT m\.id, m\.phone, m\.first_name, m\.last_name, m\.position, m\.region_id, r\.name AS region_name, m\.status, m\.status_changed_at FROM colleague_members m JOIN regions r/.test(t)) {
      return [state.members.filter((m) => params.includes(m.region_id)).map((m) => ({ ...m, region_name: regions.find((r) => r.id === m.region_id).name })), []];
    }
    if (/^SELECT COUNT\(\*\) AS n FROM colleague_requests WHERE status = 'pending'/.test(t)) return [[{ n: state.requests.filter((q) => q.status === 'pending' && params.includes(q.region_id)).length }], []];
    if (/^SELECT m\.phone, m\.region_id, m\.status, r\.name AS region_name FROM colleague_members m JOIN regions r ON r\.id = m\.region_id WHERE m\.phone IN \(\?\)$/.test(t)) {
      return [state.members.filter((m) => params[0].includes(m.phone)).map((m) => ({ ...m, region_name: regions.find((r) => r.id === m.region_id).name })), []];
    }
    if (/^INSERT IGNORE INTO colleague_members/.test(t)) {
      for (const [phone, first_name, last_name, position, region_id, status, added_by, status_changed_at] of params[0]) {
        if (!state.members.some((m) => m.phone === phone)) state.members.push({ id: state.nextId++, phone, first_name, last_name, position, region_id, status, added_by, status_changed_at });
      }
      return [{ affectedRows: params[0].length }, []];
    }
    if (/^UPDATE colleague_requests SET status = 'approved', decided_by = \?, decided_at = \? WHERE status = 'pending' AND phone IN/.test(t)) {
      state.requests.filter((q) => q.status === 'pending' && params[2].includes(q.phone)).forEach((q) => { q.status = 'approved'; });
      return [{}, []];
    }
    if (/^SELECT id, phone, region_id, status FROM colleague_members WHERE id = \?/.test(t)) return [state.members.filter((m) => m.id === params[0]), []];
    if (/^UPDATE colleague_members SET status = 'removed'/.test(t)) { state.members.find((m) => m.id === params[1]).status = 'removed'; return [{}, []]; }
    if (/^UPDATE colleague_members SET status = 'active'/.test(t)) { state.members.find((m) => m.id === params[1]).status = 'active'; return [{}, []]; }
    if (/^DELETE FROM colleague_members WHERE id = \?/.test(t)) { state.members = state.members.filter((m) => m.id !== params[0]); return [{}, []]; }
    if (/^DELETE b FROM reader_bookmarks b/.test(t)) { state.purged.push(params[0]); return [{}, []]; }
    if (/^INSERT INTO audit_log/.test(t)) { state.audit.push({ action: params[1], meta: params[4] ? JSON.parse(params[4]) : null }); return [{}, []]; }
    if (/FROM colleague_requests q JOIN regions r/.test(t)) return [state.requests.filter((q) => q.status === params[0] && params.slice(1).includes(q.region_id)).sort((a, b) => b.id - a.id).map((q) => ({ ...q, region_name: regions.find((r) => r.id === q.region_id).name })), []];
    if (/^SELECT id, phone, first_name, last_name, position, region_id, status FROM colleague_requests WHERE id = \?/.test(t)) return [state.requests.filter((q) => q.id === params[0]), []];
    if (/^SELECT id, region_id FROM colleague_members WHERE phone = \?/.test(t)) return [state.members.filter((m) => m.phone === params[0]), []];
    if (/^INSERT INTO colleague_members \(phone/.test(t)) { state.members.push({ id: state.nextId++, phone: params[0], first_name: params[1], last_name: params[2], position: params[3], region_id: params[4], status: params[5], status_changed_at: params[7] }); return [{}, []]; }
    if (/^UPDATE colleague_requests SET status = 'approved', decided_by = \?, decided_at = \? WHERE id = \?/.test(t)) { state.requests.find((q) => q.id === params[2]).status = 'approved'; return [{}, []]; }
    if (/^UPDATE colleague_requests SET status = 'rejected'/.test(t)) { const q = state.requests.find((x) => x.id === params[3]); q.status = 'rejected'; q.reason = params[0]; return [{}, []]; }
    if (/^UPDATE reader_users SET first_name = \?, last_name = \? WHERE phone = \?/.test(t)) return [{}, []];
    throw new Error(`unhandled SQL: ${t.slice(0, 120)}`);
  };
  const connection = { execute: run, query: run, beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release: () => {} };
  return { pool: { execute: run, query: run, getConnection: async () => connection }, state };
}

async function managerApp(user, db, run) {
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  app.use((req, res, next) => { req.user = user; next(); });
  app.use('/api/admin/colleagues', createColleagueAdminRouter({ pool: db.pool }));
  app.use((error, req, res, next) => { process.stderr.write(`HANDLER ERROR ${error.stack}\n`); res.status(500).json({ error: 'x' }); });
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const call = (path, { method = 'GET', body } = {}) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: server.address().port, path: `/api/admin/colleagues${path}`, method, headers: body ? { 'content-type': 'application/json' } : {} }, (res) => {
      let text = '';
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, json: text ? JSON.parse(text) : null }));
    });
    req.on('error', reject);
    req.end(body ? JSON.stringify(body) : undefined);
  });
  try { return await run(call); } finally { server.close(); server.closeAllConnections?.(); }
}
const CITY_ADMIN = { id: 11, role: 'city_admin', region_id: 51 };
const PROVINCE_ADMIN = { id: 12, role: 'province_admin', region_id: 5 };
const SUPER = { id: 1, role: 'super_admin', region_id: 1 };

test('only a center manager has a colleagues list, and only for their own center; nobody above them and no domain user does', async () => {
  const { pool } = adminDb();
  const ids = async (user) => (await manageableRegions(pool, user)).map((region) => region.id);
  assert.deepEqual(await ids(CITY_ADMIN), [51]);
  for (const user of [SUPER, PROVINCE_ADMIN, { role: 'country_admin', region_id: 1 }, { role: 'domain_user', region_id: 51 }]) assert.deepEqual(await ids(user), [], user.role);
});

test('a manager uploads the list: the preview changes nothing, the real upload adds only the new numbers, and says why the others were not', async () => {
  const db = adminDb({ members: [
    { phone: '+989121111111', first_name: 'قدیمی', last_name: 'فعال', region_id: 51 },
    { phone: '+989122222222', first_name: 'خودش', last_name: 'رفته', region_id: 51, status: 'left' },
    { phone: '+989123333333', first_name: 'اخراج', last_name: 'شده', region_id: 51, status: 'removed' },
    { phone: '+989124444444', first_name: 'جای', last_name: 'دیگر', region_id: 61 },
  ] });
  const csv = ['شماره,نام,نام خانوادگی,سمت', '09125555555,علی,رضایی,کارشناس', '09121111111,قدیمی,فعال', '09122222222,خودش,رفته', '09123333333,اخراج,شده', '09124444444,جای,دیگر', '0912,بد,شماره'].join('\n');
  await managerApp(CITY_ADMIN, db, async (call) => {
    const before = db.state.members.length;
    const preview = await call('/import', { method: 'POST', body: { region_id: 51, csv, commit: false } });
    assert.equal(preview.status, 200);
    assert.equal(preview.json.committed, false);
    assert.deepEqual(preview.json.report, { new: 1, duplicate: 1, left: 1, removed: 1, elsewhere: 1, invalid: 1 });
    assert.equal(db.state.members.length, before, 'a preview writes nothing');
    assert.ok(preview.json.issues.some((issue) => /ثبت شده/.test(issue.reason) && /شیراز/.test(issue.reason)), 'a number of another place says where it is');
    assert.ok(preview.json.issues.every((issue) => !/09|\+98/.test(issue.reason)), 'no number is repeated in the answer');

    const real = await call('/import', { method: 'POST', body: { region_id: 51, csv, commit: true } });
    assert.equal(real.json.committed, true);
    assert.equal(db.state.members.length, before + 1);
    const added = db.state.members.find((m) => m.phone === '+989125555555');
    assert.deepEqual([added.first_name, added.last_name, added.region_id, added.status, added.position], ['علی', 'رضایی', 51, 'active', 'کارشناس']);
    assert.equal(db.state.members.find((m) => m.phone === '+989122222222').status, 'left', 'someone who left is not brought back by an upload');
    assert.equal(db.state.members.find((m) => m.phone === '+989123333333').status, 'removed');
    assert.equal(db.state.members.find((m) => m.phone === '+989124444444').region_id, 61, 'nobody is taken from another place');
    assert.deepEqual(db.state.audit.at(-1), { action: 'colleague.import', meta: { new: 1, duplicate: 1, left: 1, removed: 1, elsewhere: 1, invalid: 1 } });
    assert.ok(!JSON.stringify(db.state.audit).includes('09125555555') && !JSON.stringify(db.state.audit).includes('+98912'), 'the event log has counts, never numbers');
  });
});

test('a manager only works on their own places; bad input is refused; a domain user has no access', async () => {
  const db = adminDb({ members: [{ phone: '+989124444444', first_name: 'ش', last_name: 'ی', region_id: 61 }] });
  await managerApp(CITY_ADMIN, db, async (call) => {
    assert.equal((await call('/import', { method: 'POST', body: { region_id: 61, csv: '09125555555,علی,رضایی', commit: true } })).status, 400, 'another province');
    assert.equal((await call('/import', { method: 'POST', body: { region_id: 52, csv: '09125555555,علی,رضایی', commit: true } })).status, 400, 'a sibling city');
    assert.equal((await call('/import', { method: 'POST', body: { csv: '09125555555,علی,رضایی', commit: false } })).status, 200, 'no place is asked for: it is the manager\'s own center');
    assert.equal((await call('/import', { method: 'POST', body: { region_id: 51, csv: '', commit: true } })).status, 400);
    assert.equal((await call('/import', { method: 'POST', body: { region_id: 'x', csv: 'a' } })).status, 400);
    assert.equal(db.state.members.length, 1);
    assert.equal((await call('/1/kick', { method: 'POST', body: {} })).status, 404, 'a member of another place does not exist for this manager');
    assert.equal((await call('/1', { method: 'DELETE' })).status, 404);
    assert.equal((await call('/')).json.total, 0);
  });
  await managerApp({ id: 9, role: 'domain_user', region_id: 51 }, db, async (call) => {
    assert.equal((await call('/')).status, 403);
    assert.equal((await call('/import', { method: 'POST', body: {} })).status, 403);
  });
  for (const user of [PROVINCE_ADMIN, SUPER]) {
    await managerApp(user, db, async (call) => {
      assert.equal((await call('/')).status, 403, `${user.role} has no colleagues list`);
      assert.equal((await call('/import', { method: 'POST', body: { region_id: 52, csv: '09125555555,علی,رضایی', commit: true } })).status, 403);
    });
  }
});

test('kicking out, bringing back, deleting: each acts on one place\'s member, ends the internal-news access, and clears their saved internal news', async () => {
  const db = adminDb({ members: [{ phone: '+989121111111', first_name: 'ا', last_name: 'ب', region_id: 51 }] });
  await managerApp(CITY_ADMIN, db, async (call) => {
    assert.equal((await call('/1/kick', { method: 'POST', body: {} })).status, 200);
    assert.equal(db.state.members[0].status, 'removed');
    assert.deepEqual(db.state.purged, ['+989121111111']);
    assert.equal((await call('/1/restore', { method: 'POST', body: {} })).status, 200);
    assert.equal(db.state.members[0].status, 'active');
    assert.equal((await call('/1', { method: 'DELETE' })).status, 200);
    assert.equal(db.state.members.length, 0);
    assert.deepEqual(db.state.audit.map((entry) => entry.action), ['colleague.kick', 'colleague.restore', 'colleague.delete']);
  });
});

test('requests: a manager sees only their places\' requests; approving puts the person in the list with the name asked for; refusing keeps a reason', async () => {
  const db = adminDb({ requests: [
    { phone: '+989121111111', first_name: 'علی', last_name: 'رضایی', region_id: 51 },
    { phone: '+989122222222', first_name: 'سارا', last_name: 'احمدی', region_id: 61 },
    { phone: '+989123333333', first_name: 'ب', last_name: 'ج', region_id: 51 },
  ] });
  await managerApp(CITY_ADMIN, db, async (call) => {
    const list = await call('/requests');
    assert.deepEqual(list.json.items.map((item) => item.first_name), ['ب', 'علی'], 'newest first, and nothing of Fars');
    assert.equal((await call('/requests/2/approve', { method: 'POST', body: {} })).status, 404, 'a request of another place');
    assert.equal((await call('/requests/1/approve', { method: 'POST', body: {} })).status, 200);
    assert.deepEqual(db.state.members.map((m) => [m.phone, m.region_id, m.status]), [['+989121111111', 51, 'active']]);
    assert.equal(db.state.requests[0].status, 'approved');
    assert.equal((await call('/requests/1/approve', { method: 'POST', body: {} })).status, 404, 'once');
    assert.equal((await call('/requests/3/reject', { method: 'POST', body: { reason: '  نمی‌شناسیم  ' } })).status, 200);
    assert.deepEqual([db.state.requests[2].status, db.state.requests[2].reason], ['rejected', 'نمی‌شناسیم']);
    assert.equal((await call('/')).json.pending, 0);
  });
  const taken = adminDb({ members: [{ phone: '+989121111111', first_name: 'ا', last_name: 'ب', region_id: 61 }], requests: [{ phone: '+989121111111', first_name: 'ا', last_name: 'ب', region_id: 51 }] });
  await managerApp(CITY_ADMIN, taken, async (call) => {
    assert.equal((await call('/requests/1/approve', { method: 'POST', body: {} })).status, 409, 'a number already in another place is not taken over');
  });
});

// ---------- the colleague's own side ----------

const HOME = { ...RECEIVE_SETTINGS };
const member = (extra = {}) => ({ id: 1, phone: PHONE, first_name: 'علی', last_name: 'رضایی', position: null, region_id: 51, status: 'active', ...extra });

test('a number in the list needs no signup form: the account is made at once with the name from the list, and the reader is a colleague', async () => {
  await withReaderApp({ settings: HOME }, async ({ db, requestInbound, inboundStatus, sendSms, call }) => {
    db.members.push(member());
    const { json } = await requestInbound('09121234567');
    await sendSms(json.body);
    const status = await inboundStatus(json.handle);
    assert.equal(status.json.status, 'confirmed');
    assert.equal(status.json.needs_signup, undefined, 'no form');
    assert.deepEqual([status.json.user.first_name, status.json.user.last_name, status.json.user.unit_id, status.json.user.colleague], ['علی', 'رضایی', 51, true]);
    assert.ok(status.cookie);
    const me = await call('/api/reader/me', { cookie: status.cookie });
    assert.equal(me.json.user.colleague, true);
  });
});

test('a number that left or was kicked out gets the ordinary signup form, and is not a colleague', async () => {
  for (const status of ['left', 'removed']) {
    await withReaderApp({ settings: HOME }, async ({ db, requestInbound, inboundStatus, sendSms }) => {
      db.members.push(member({ status }));
      const { json } = await requestInbound('09121234567');
      await sendSms(json.body);
      const answer = await inboundStatus(json.handle);
      assert.equal(answer.json.needs_signup, true, status);
      assert.equal(db.users.length, 0);
    });
  }
});

test('a colleague\'s name is the list\'s: the profile cannot change it; leaving, joining again and kicked-out states work as promised', async () => {
  await withReaderApp({ settings: HOME }, async ({ db, requestInbound, inboundStatus, sendSms, call }) => {
    db.members.push(member());
    const { json } = await requestInbound('09121234567');
    await sendSms(json.body);
    const cookie = (await inboundStatus(json.handle)).cookie;
    const patch = await call('/api/reader/me', { method: 'PATCH', cookie, body: { first_name: 'دیگری', last_name: 'نام', is_student: false, student_no: '', unit_id: 51 } });
    assert.equal(patch.status, 200);
    assert.deepEqual([patch.json.user.first_name, patch.json.user.last_name], ['علی', 'رضایی'], 'the typed name is ignored');
    assert.equal(db.users[0].first_name, 'علی');

    assert.equal((await call('/api/reader/colleague', { cookie })).json.state, 'member');
    assert.equal((await call('/api/reader/colleague/leave', { method: 'POST', cookie, body: {} })).json.state, 'left');
    assert.equal(db.members[0].status, 'left');
    assert.deepEqual(db.purged, [PHONE], 'the internal news they had saved are cleared from their list');
    assert.equal((await call('/api/reader/me', { cookie })).json.user.colleague, false, 'at once');
    assert.equal((await call('/api/reader/colleague', { cookie })).json.state, 'left');
    assert.equal((await call('/api/reader/colleague/join', { method: 'POST', cookie, body: {} })).json.state, 'member');
    assert.equal((await call('/api/reader/me', { cookie })).json.user.colleague, true);

    db.members[0].status = 'removed';
    const refused = await call('/api/reader/colleague/join', { method: 'POST', cookie, body: {} });
    assert.equal(refused.status, 403);
    assert.equal(refused.json.code, 'removed');
    assert.equal((await call('/api/reader/me', { cookie })).json.user.colleague, false);
    assert.equal((await call('/api/reader/colleague', { cookie })).json.state, 'removed');
  });
});

test('asking to join: one open request, a week of waiting after a refusal, nobody else is asked for, a signed-out visitor cannot ask', async () => {
  await withReaderApp({ settings: HOME }, async ({ db, clock, requestInbound, inboundStatus, sendSms, call, signup }) => {
    assert.equal((await call('/api/reader/colleague')).status, 401);
    assert.equal((await call('/api/reader/colleague/request', { method: 'POST', body: {} })).status, 401);
    const { json } = await requestInbound('09121234567');
    await sendSms(json.body);
    const token = (await inboundStatus(json.handle)).json.signup_token;
    const signed = await signup(token, { colleague: true });
    assert.equal(signed.status, 201);
    assert.equal(signed.json.colleague_request, 'pending');
    assert.equal(signed.json.user.colleague, false, 'until a manager approves it');
    assert.equal(db.requests.length, 1);
    assert.deepEqual([db.requests[0].phone, db.requests[0].region_id, db.requests[0].status], [PHONE, 51, 'pending']);
    const cookie = signed.cookie;
    assert.deepEqual((await call('/api/reader/colleague', { cookie })).json, { state: 'pending', region_name: 'تهران جنوب' });
    const again = await call('/api/reader/colleague/request', { method: 'POST', cookie, body: {} });
    assert.equal(again.status, 409);
    assert.equal(again.json.code, 'pending');
    assert.equal((await call('/api/reader/colleague/request', { method: 'DELETE', cookie, body: {} })).status, 200);
    assert.equal(db.requests[0].status, 'cancelled');
    assert.equal((await call('/api/reader/colleague/request', { method: 'POST', cookie, body: { position: 'کارشناس' } })).status, 201);

    // a refusal: a week to wait
    const open = db.requests.at(-1);
    open.status = 'rejected';
    open.decided_at = new Date(clock.now);
    open.reason = 'نمی‌شناسیم';
    const state = (await call('/api/reader/colleague', { cookie })).json;
    assert.deepEqual([state.state, state.reason, state.can_retry], ['rejected', 'نمی‌شناسیم', false]);
    const early = await call('/api/reader/colleague/request', { method: 'POST', cookie, body: {} });
    assert.equal(early.status, 429);
    assert.equal(early.json.code, 'cooldown');
    clock.now += 8 * 24 * 3600_000;
    assert.equal((await call('/api/reader/colleague', { cookie })).json.can_retry, true);
    assert.equal((await call('/api/reader/colleague/request', { method: 'POST', cookie, body: {} })).status, 201);
    assert.equal((await call('/api/reader/colleague/request', { method: 'POST', cookie, body: { region_id: 999999 } })).status, 409, 'one open request at a time');
  });
});

test('the chain of a listed colleague: the place of the list, its province, the country; the same rule as a dashboard user', async () => {
  const pool = { execute: async (sql, params) => {
    if (/FROM colleague_members/.test(sql)) return [params[0] === PHONE ? [member({ region_id: 51 })] : [], []];
    const tree = { 51: { id: 51, parent_id: 5 }, 5: { id: 5, parent_id: 1 }, 1: { id: 1, parent_id: null } };
    return [tree[params[0]] ? [tree[params[0]]] : [], []];
  } };
  assert.deepEqual(await colleagueOrigins(pool, { phone: PHONE }), [51, 5, 1]);
  assert.equal(await colleagueOrigins(pool, { phone: '+989129999999' }), null);
  assert.equal(await colleagueOrigins(pool, { phone: null }), null);
});

// ---------- the pages ----------

test('the manager panel has the colleagues page for managers only, with the upload, the preview, the list and the requests', () => {
  const version = JSON.parse(read('package.json')).version;
  const html = read('public/dashboard/index.html');
  const js = read(`public/dashboard/dashboard.v${version}.js`);
  for (const id of ['colleagues-view', 'colleagues-file', 'colleagues-preview', 'colleagues-list', 'colleagues-requests']) assert.match(html, new RegExp(`id="${id}"`), id);
  assert.ok(!html.includes('colleagues-region'), 'no choice of place any more');
  assert.match(html, /data-view="colleagues"\s+data-show-roles="city_admin"/);
  assert.match(js, /\(view === "colleagues" && state\.user\?\.role !== "city_admin"\)/);
  assert.match(js, /\/api\/admin\/colleagues\/import/);
  assert.match(js, /commit: false/);
  assert.match(js, /commit: true/);
  assert.match(js, /TextDecoder\("windows-1256"\)/, 'a CSV saved by a Persian Excel opens correctly');
  assert.match(js, /data-colleague-action="kick"/);
  assert.match(js, /\/api\/admin\/colleagues\/\$\{id\}\$\{action === "delete" \? "" : `\/\$\{action\}`\}/);
});

test('the reader pages: «همکار» on the signup form with the message, and the colleague block of the profile', () => {
  const version = JSON.parse(read('package.json')).version;
  const module = read(`public/shared/reader-account.v${version}.js`);
  for (const text of ['همکار هستم', 'این شماره در فهرست همکاران نیست', 'ترک کانال اختصاصی', 'پیوستن دوباره', 'درخواست همکاری', 'در انتظار تأیید']) assert.ok(module.includes(text), text);
  assert.match(module, /\/api\/reader\/colleague\/leave/);
  assert.match(module, /colleague: true/);
});

test('deleting from the list is sent as JSON like every other write, so the server does not refuse it', () => {
  const version = JSON.parse(read('package.json')).version;
  const js = read(`public/dashboard/dashboard.v${version}.js`);
  assert.match(js, /\{ method: action === "delete" \? "DELETE" : "POST", body: \{\} \}/);
  assert.match(js, /if \(body === undefined && method !== "GET" && !formData\) body = \{\};\s*if \(body !== undefined\) headers\["content-type"\] = "application\/json";/, 'the safety net in the shared helper');
});

test('the request line: the number (in colour), the position, then «date ساعت time» without a dash; no city name; the title says «درخواست‌های همکاران»', () => {
  const version = JSON.parse(read('package.json')).version;
  const js = read(`public/dashboard/dashboard.v${version}.js`);
  const block = js.slice(js.indexOf('async function loadColleagueRequests'), js.indexOf('function initColleagues'));
  assert.match(block, /<bdi class="colleague-phone" dir="ltr">\$\{escapeHtml\(phoneText\(item\.phone\)\)\}<\/bdi>/);
  assert.match(block, /\$\{dateDisplay\.format\(new Date\(item\.created_at\)\)\} ساعت \$\{dateTimeDisplay\.format\(new Date\(item\.created_at\)\)\}/);
  assert.ok(!block.includes('region_name') && !block.includes(' — '), 'no city name and no dash');
  assert.match(read('public/dashboard/index.html'), /<h2 id="colleagues-requests-title">درخواست‌های همکاران<\/h2>/);
  assert.match(read(`public/dashboard/styles.v${version}.css`), /\.colleague-phone\{color:var\(--primary\);font-weight:700\}/);
});

test('the upload is a drop zone (also reachable by click and keyboard), and the sample file the page offers is read by the same parser', () => {
  const version = JSON.parse(read('package.json')).version;
  const html = read('public/dashboard/index.html');
  const js = read(`public/dashboard/dashboard.v${version}.js`);
  assert.match(html, /id="colleagues-drop"\s+class="drop-zone"\s+role="button"\s+tabindex="0"/);
  assert.match(html, /id="colleagues-file" type="file" accept="\.csv,\.txt,text\/csv,text\/plain" hidden/, 'the chooser is only the fallback behind the zone');
  assert.match(html, /id="colleagues-sample"[^>]*>دریافت نمونهٔ فایل CSV/);
  assert.match(js, /zone\.addEventListener\("drop", \(event\) => \{\s*event\.preventDefault\(\);/);
  assert.match(js, /previewColleagueFile\(event\.dataTransfer\?\.files\?\.\[0\]\)/);
  assert.match(js, /event\.key === "Enter" \|\| event\.key === " "/);
  assert.match(js, /for \(const type of \["dragenter", "dragover"\]\)/);
  assert.match(js, /فقط فایل CSV پذیرفته می‌شود/);
  // the sample is made in the page: take it out of the source and read it like an upload
  const sample = new Function(`${js.slice(js.indexOf('const COLLEAGUE_SAMPLE_CSV'), js.indexOf('function downloadColleagueSample'))}\nreturn COLLEAGUE_SAMPLE_CSV;`)();
  const parsed = parseColleagueCsv(sample);
  assert.deepEqual(parsed.problems, []);
  assert.deepEqual(parsed.rows.map((row) => [row.first_name, row.last_name, row.position]), [['علی', 'رضایی', 'کارشناس آموزش'], ['سارا', 'احمدی', null]]);
});

test('PUT /api/reader/unit: a signed-in reader\'s center follows the page; a stranger and a wrong place are refused', async () => {
  await withReaderApp({ settings: HOME }, async ({ db, requestInbound, inboundStatus, sendSms, call, signup }) => {
    db.regions.push({ id: 52, type: 'city', visibility_override: 'auto' });
    assert.equal((await call('/api/reader/unit', { method: 'PUT', body: { unit_id: 52 } })).status, 401);
    const { json } = await requestInbound('09121234567');
    await sendSms(json.body);
    const signed = await signup((await inboundStatus(json.handle)).json.signup_token);
    const cookie = signed.cookie;
    assert.equal(db.users[0].unit_id, 51);
    const moved = await call('/api/reader/unit', { method: 'PUT', cookie, body: { unit_id: 52 } });
    assert.deepEqual([moved.status, moved.json.unit_id, db.users[0].unit_id], [200, 52, 52]);
    assert.equal((await call('/api/reader/me', { cookie })).json.user.unit_id, 52);
    for (const bad of [0, -1, 'abc', null, 99999]) assert.equal((await call('/api/reader/unit', { method: 'PUT', cookie, body: { unit_id: bad } })).status, 400, String(bad));
    assert.equal(db.users[0].unit_id, 52, 'nothing changed by a refused call');
  });
});
