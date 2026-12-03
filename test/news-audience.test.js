import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { readFileSync, readdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { hashToken } from '../src/auth/sessions.js';
import { AUDIENCES, audienceVisibility, colleagueOrigins } from '../src/lib/colleague.js';
import { createMediaRouter } from '../src/routes/media.js';
import { createPublicRouter } from '../src/routes/public.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const read = (relative) => readFileSync(`${root}${relative}`, 'utf8');

// ---------- a small database: one city (51) in one province (5) in the country (1) ----------
const REGIONS = new Map([[51, { id: 51, parent_id: 5 }], [5, { id: 5, parent_id: 1 }], [1, { id: 1, parent_id: null }]]);
const CITY = { id: 51, name: 'تهران جنوب', province_id: 5, province_name: 'تهران', country_id: 1 };
const COLLEAGUE_TOKEN = 'colleague-session-token';
const PUBLIC_ROW = { id: 1, title: 'خبر عمومی', summary: 's', news_type: 'news', category_id: null, category_name: null, published_at: new Date(Date.UTC(2026, 10, 20)), expires_at: null, is_pinned: 0, is_urgent: 0, view_count: 3, publisher_name: 'x', publisher_unit: 'y', source_url: null, audience: 'public', scope_region_id: 51, scope_type: 'city', scope_name: 'تهران جنوب' };
const INTERNAL_ROW = { ...PUBLIC_ROW, id: 2, title: 'خبر داخلی', audience: 'staff' };

function database() {
  const log = [];
  const answer = async (sql, params = []) => {
    const text = sql.replace(/\s+/g, ' ').trim();
    log.push({ sql: text, params });
    if (/^SELECT city\.id, city\.name/.test(text)) return [[CITY], []];
    if (/^SELECT sibling\.id/.test(text)) return [[], []];
    if (/^SELECT id, parent_id FROM regions WHERE id = \?/.test(text)) return [REGIONS.has(params[0]) ? [REGIONS.get(params[0])] : [], []];
    if (/^SELECT u\.id AS staff_id/.test(text)) {
      const ok = Buffer.from(params[0]).toString('hex') === hashToken(COLLEAGUE_TOKEN).toString('hex');
      return [ok ? [{ staff_id: 11, full_name: 'علی رضایی', role: 'city_admin', region_id: 51, domain_name: null, level: 'city', region_name: 'تهران جنوب', parent_name: 'تهران' }] : [], []];
    }
    if (/^SELECT id, phone, first_name, last_name, is_student, student_no, unit_id FROM reader_users WHERE staff_user_id = \?/.test(text)) return [[{ id: 7, phone: null, first_name: 'علی', last_name: 'رضایی', is_student: 0, student_no: null, unit_id: 51 }], []];
    if (/FROM news n/.test(text) && /LEFT JOIN regions origin/.test(text)) {
      // what the database would answer: an internal news only when the query itself asks for internal news of region 51
      const internalAllowed = /n\.audience = 'staff' AND n\.origin_region_id IN \(\?, \?, \?\)/.test(text) && params.includes(51);
      const pinned = /n\.is_pinned = 1/.test(text);
      return [pinned ? [] : [PUBLIC_ROW, ...(internalAllowed ? [INTERNAL_ROW] : [])], []];
    }
    if (/^SELECT n\.id, n\.title, n\.summary, n\.news_type, n\.published_at/.test(text)) {
      const internalAllowed = /n\.audience = 'staff' AND n\.origin_region_id IN/.test(text);
      return [[{ ...INTERNAL_ROW, cover_stored_name: null, cover_dominant_color: null }].filter(() => internalAllowed), []];
    }
    if (/^SELECT n\.id, n\.title, n\.summary, n\.body_html/.test(text)) {
      const internalAllowed = /n\.audience = 'staff' AND n\.origin_region_id IN/.test(text);
      return [internalAllowed ? [{ ...INTERNAL_ROW, body_html: '<p>x</p>', category_id: null, cover_attachment_id: null, byline_show_person: null }] : [], []];
    }
    if (/FROM attachments/.test(text)) return [[], []];
    if (/FROM settings/.test(text)) return [[], []];
    return [[], []];
  };
  return { pool: { query: answer, execute: answer }, log, newsQueries: () => log.filter((entry) => /FROM news n/.test(entry.sql) && /LEFT JOIN regions origin/.test(entry.sql)) };
}

async function publicApp(db, run) {
  const app = express();
  app.use(express.json());
  app.use(createPublicRouter({ pool: db.pool, config: { nodeEnv: 'test', publicUrl: 'https://news.example.ir', appSecret: 'x'.repeat(64) }, events: new EventEmitter(), staticAssets: null }));
  app.use((error, request, response, next) => { process.stderr.write(`HANDLER ERROR ${error.stack}\n`); response.status(500).end(); });
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const get = (urlPath, cookie) => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: server.address().port, path: urlPath, headers: cookie ? { cookie } : {} }, (res) => {
      let text = '';
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text, json: /json/.test(res.headers['content-type'] ?? '') && text ? JSON.parse(text) : null }));
    }).on('error', reject);
  });
  try { return await run({ get }); } finally { server.close(); server.closeAllConnections?.(); }
}

const FEED = '/api/public/feed?city=51&scope=all&limit=12';
const COLLEAGUE = `pnu_session=${COLLEAGUE_TOKEN}`;

// ---------- the rule ----------

test('the region chain of a colleague: the center, its province and the country; nothing else, and only for dashboard users', async () => {
  const { pool } = database();
  assert.deepEqual(await colleagueOrigins(pool, { staff: { role_label: 'x' }, unit_id: 51 }), [51, 5, 1]);
  assert.deepEqual(await colleagueOrigins(pool, { staff: {}, unit_id: 5 }), [5, 1], 'a province colleague: the province and the country, not its cities');
  assert.deepEqual(await colleagueOrigins(pool, { staff: {}, unit_id: 1 }), [1]);
  assert.equal(await colleagueOrigins(pool, { first_name: 'دانشجو', unit_id: 51 }), null, 'an ordinary reader is not a colleague');
  assert.equal(await colleagueOrigins(pool, null), null);
  assert.equal(await colleagueOrigins(pool, undefined), null);
  assert.equal(await colleagueOrigins(pool, { staff: {}, unit_id: 999 }), null, 'an unknown place is nobody');
  assert.deepEqual(AUDIENCES, ['public', 'staff']);
});

test('the SQL for «who may see this»: only public news for everybody, internal news of the chain added for a colleague', () => {
  const everybody = audienceVisibility(null, 'T', [9]);
  assert.equal(everybody.sql, "(n.audience = 'public' AND T)");
  assert.deepEqual(everybody.values, [9]);
  assert.ok(!everybody.sql.includes('staff'));
  assert.equal(audienceVisibility([], 'T').sql, "(n.audience = 'public' AND T)", 'an empty chain is not a colleague');
  const colleague = audienceVisibility([51, 5, 1], 'T', [9], { staffExtraSql: 'X = ?', staffExtraValues: ['city'] });
  assert.equal(colleague.sql, "((n.audience = 'public' AND T) OR (n.audience = 'staff' AND n.origin_region_id IN (?, ?, ?) AND X = ?))");
  assert.deepEqual(colleague.values, [9, 51, 5, 1, 'city']);
});

// ---------- the feed ----------

test('the public feed: everybody gets public news only, from a query that never mentions internal news, with a public header', async () => {
  const db = database();
  await publicApp(db, async ({ get }) => {
    const answer = await get(FEED);
    assert.equal(answer.status, 200);
    assert.deepEqual(answer.json.items.map((item) => item.title), ['خبر عمومی']);
    assert.equal(answer.headers['cache-control'], 'public, max-age=15');
    for (const entry of db.newsQueries()) {
      assert.match(entry.sql, /n\.audience = 'public'/);
      assert.ok(!entry.sql.includes("n.audience = 'staff'"), 'a public request never asks for internal news');
    }
    // the colleague flag of the page is only a hint: without a valid session it changes nothing
    const pretender = await get(`${FEED}&colleague=1`, 'pnu_session=not-a-session');
    assert.deepEqual(pretender.json.items.map((item) => item.title), ['خبر عمومی']);
    assert.equal(pretender.headers['cache-control'], 'public, max-age=15');
  });
});

test('a colleague of the center gets the internal news in the same feed, privately: not cacheable by anybody', async () => {
  const db = database();
  await publicApp(db, async ({ get }) => {
    const answer = await get(`${FEED}&colleague=1`, COLLEAGUE);
    assert.equal(answer.status, 200);
    assert.deepEqual(answer.json.items.map((item) => [item.title, item.audience]), [['خبر عمومی', 'public'], ['خبر داخلی', 'staff']]);
    assert.equal(answer.headers['cache-control'], 'private, no-store');
    const asked = db.newsQueries()[0];
    assert.ok(asked.params.includes(51) && asked.params.includes(5) && asked.params.includes(1), 'the whole chain is in the query');
  });
});

test('a colleague\'s answer never reaches anybody else through the cache, in either order', async () => {
  for (const order of [['colleague', 'public'], ['public', 'colleague']]) {
    const db = database();
    await publicApp(db, async ({ get }) => {
      const answers = {};
      for (const who of order) answers[who] = await get(FEED, who === 'colleague' ? COLLEAGUE : undefined);
      assert.deepEqual(answers.public.json.items.map((item) => item.title), ['خبر عمومی'], order.join(' then '));
      assert.deepEqual(answers.colleague.json.items.map((item) => item.title), ['خبر عمومی', 'خبر داخلی'], order.join(' then '));
      assert.ok(!answers.public.text.includes('خبر داخلی'));
    });
  }
});

test('the other readers of news ask the same question: saved-news snapshots and the page of one news show internal news to colleagues only', async () => {
  const db = database();
  await publicApp(db, async ({ get }) => {
    const snapshotsPublic = await get('/api/public/news-snapshots?ids=2');
    assert.deepEqual(snapshotsPublic.json.items, [], 'for the public the internal news is simply not there');
    const snapshotsColleague = await get('/api/public/news-snapshots?ids=2', COLLEAGUE);
    assert.equal(snapshotsColleague.json.items.length, 1);
    assert.equal(snapshotsColleague.json.items[0].audience, 'staff');
    assert.equal(snapshotsColleague.headers['cache-control'], 'private, no-store');

    const pagePublic = await get('/api/public/news/2');
    assert.equal(pagePublic.status, 404, 'not «forbidden»: it does not exist for them');
    assert.ok(!pagePublic.text.includes('داخلی'));
    const pageColleague = await get('/api/public/news/2', COLLEAGUE);
    assert.equal(pageColleague.status, 200);
    assert.equal(pageColleague.json.item.audience, 'staff');
    assert.equal(pageColleague.headers['cache-control'], 'private, no-store');
    // the plain share link of an internal news never puts its title in a page for strangers
    const shared = await get('/n/2');
    assert.equal(shared.status, 404);
    assert.ok(!shared.text.includes('خبر داخلی'));
  });
});

// ---------- pictures and files ----------

test('the pictures of an internal news are served to a colleague of its region only, and privately', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'audience-'));
  try {
    await mkdir(path.join(dir, 'img/2026/11'), { recursive: true });
    const name = 'a'.repeat(32);
    await writeFile(path.join(dir, `img/2026/11/${name}-800.webp`), 'webp');
    const rowFor = { internal: { stored_name: `img/2026/11/${name}`, audience: 'staff', origin_region_id: 51 }, foreign: { stored_name: `img/2026/11/${name}`, audience: 'staff', origin_region_id: 77 }, public: { stored_name: `img/2026/11/${name}`, audience: 'public', origin_region_id: 51 } };
    for (const [kind, row] of Object.entries(rowFor)) {
      const base = database();
      const pool = { ...base.pool, execute: async (sql, params) => (/FROM attachments a JOIN news n/.test(sql) ? [[row], []] : base.pool.execute(sql, params)) };
      const app = express();
      app.use(createMediaRouter({ pool, uploadRoot: dir, config: { nodeEnv: 'test', appSecret: 'x'.repeat(64) } }));
      app.use((error, request, response, next) => { process.stderr.write(`HANDLER ERROR ${error.stack}\n`); response.status(500).end(); });
      const server = http.createServer(app);
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const get = (cookie) => new Promise((resolve, reject) => {
        http.get({ host: '127.0.0.1', port: server.address().port, path: `/media/img/2026/11/${name}-800.webp`, headers: cookie ? { cookie } : {} }, (res) => { res.resume(); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers })); }).on('error', reject);
      });
      try {
        const stranger = await get();
        const colleague = await get(COLLEAGUE);
        if (kind === 'internal') {
          assert.equal(stranger.status, 404, 'a stranger gets «not found»');
          assert.equal(colleague.status, 200);
          assert.equal(colleague.headers['cache-control'], 'private, no-store');
        } else if (kind === 'foreign') {
          assert.equal(colleague.status, 404, 'a colleague of another place does not get it either');
        } else {
          assert.equal(stranger.status, 200);
          assert.match(stranger.headers['cache-control'], /immutable/);
        }
      } finally {
        server.close();
        server.closeAllConnections?.();
      }
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ---------- nothing reads news without thinking about the audience ----------

test('every place that reads news for the public decides about the audience (so a new query cannot forget it)', () => {
  const files = ['src/routes/public.js', 'src/routes/media.js'];
  const reads = [];
  for (const file of files) {
    const source = read(file);
    for (const match of source.matchAll(/`[^`]*(?:FROM news n|JOIN news n)[^`]*`/g)) reads.push({ file, text: match[0] });
  }
  assert.ok(reads.length >= 7, `found ${reads.length} reads of the news table`);
  for (const { file, text } of reads) assert.ok(/audience|\$\{filters\.join/.test(text), `${file} reads news without «audience»: ${text.slice(0, 90).replace(/\s+/g, ' ')}…`);
  // the places that read news through the shared filters get it from there
  assert.match(read('src/routes/public.js'), /audienceVisibility\(origins, publicParts\.join\(' AND '\), publicValues, staffScope\)/);
  // the reads that are allowed not to know about it: the bookmark existence check returns no content, the admin panel is not public
  const bookmarks = read('src/routes/reader-bookmarks.js');
  const bookmarkReads = [...bookmarks.matchAll(/SELECT [^'`]*? FROM news\b[^'`]*/g)].map((match) => match[0]);
  assert.deepEqual(bookmarkReads, ['SELECT id FROM news WHERE id IN (?)'], 'the bookmark check only asks which ids exist and returns no news content');
  for (const file of readdirSync(`${root}src/routes`).filter((name) => name.endsWith('.js'))) {
    // news-attachments.js is the upload side of the dashboard (every route there needs a signed-in dashboard user)
    if (['public.js', 'media.js', 'reader-bookmarks.js', 'news-attachments.js'].includes(file) || file.includes('admin') || file === 'auth.js') continue;
    assert.ok(!/FROM news\b|JOIN news\b/.test(read(`src/routes/${file}`)), `${file} reads news: add it to this list and decide about the audience`);
  }
});

test('the service worker never keeps a private answer, and never touches a colleague\'s feed', () => {
  const sw = read(readdirSync(`${root}public`).includes('sw.js') ? 'public/sw.js' : 'public/sw.js');
  assert.match(sw, /const isPrivate = \(response\) => \/\\b\(private\|no-store\)\\b\/i\.test\(response\.headers\.get\('Cache-Control'\) \|\| ''\);/);
  assert.match(sw, /if \(response\.ok && !isPrivate\(response\)\) \{\s*await cache\.put\(request, response\.clone\(\)\);/);
  assert.match(sw, /async function storeFeed\(cache, key, response\) \{\s*if \(!response\.ok \|\| isPrivate\(response\)\) return;/);
  assert.match(sw, /if \(url\.searchParams\.has\('colleague'\)\) return;\s*event\.respondWith\(handleFeed\(request, url, event\)\);/);
});

// ---------- publishing ----------

test('publishing: the audience is a choice of the publisher (public by default), validated, never for portal news, and shown in the panel', () => {
  const admin = read('src/routes/news-admin.js');
  assert.match(admin, /const audience = request\.body\?\.audience \?\? 'public';\s*if \(!AUDIENCES\.includes\(audience\)\)/);
  assert.match(admin, /INSERT INTO news \(title, summary, body_html, search_text, category_id, news_type, audience, origin_region_id/);
  assert.match(admin, /news_type = \?, audience = \?, expires_at = \?/);
  assert.match(admin, /audience === 'staff' && context\.news\.source_hash/);
  const migration = read('migrations/2026113001_news_audience.sql');
  assert.match(migration, /ADD COLUMN IF NOT EXISTS audience ENUM\('public','staff'\) NOT NULL DEFAULT 'public'/);
  const html = read('public/dashboard/index.html');
  assert.match(html, /name="audience"\s+value="public"\s+checked/);
  assert.match(html, /name="audience"\s+value="staff"/);
  assert.match(html, /فقط همکاران/);
});

// ---------- the page ----------

test('the page: a colleague is recognised from the server, the three level switches are turned off once per device, cards carry a label', () => {
  const version = JSON.parse(read('package.json')).version;
  const app = read(`public/reader/app.v${version}.js`);
  assert.match(app, /\.\.\.\(colleagueViewer \? \{ colleague: '1' \} : \{\}\)/);
  assert.match(app, /if \(localStorage\.getItem\(COLLEAGUE_DEFAULTS_KEY\) === who\) return false;\s*localStorage\.setItem\(COLLEAGUE_DEFAULTS_KEY, who\);/, 'once per reader on a device: the reader\'s own choice is never overwritten afterwards');
  assert.match(app, /prefs\.country = false;\s*prefs\.province = false;\s*prefs\.siblings = false;/);
  assert.match(app, /const badge = item\.audience === 'staff' \? '<span class="internal-label">داخلی<\/span>' : '';/);
  assert.equal((app.match(/syncColleague\(/g) ?? []).length, 5, 'defined once and called when the reader becomes known, changes, is gone, or is asked about again');
  const reader = read('src/routes/reader-auth.js');
  assert.match(reader, /const decorate = async \(user\) => \(\{ \.\.\.user, colleague: Boolean\(await colleagueOrigins\(pool, user\)\) \}\);/);
});

test('a colleague\'s feed is never served from the shared cache (the people who publish see a new news at once); a public one is', async () => {
  const db = database();
  await publicApp(db, async ({ get }) => {
    await get(FEED, COLLEAGUE);
    await get(FEED, COLLEAGUE);
    assert.equal(db.newsQueries().filter((entry) => !/n\.is_pinned = 1/.test(entry.sql)).length, 2, 'asked twice, answered twice from the database');
    const before = db.newsQueries().length;
    await get(FEED);
    await get(FEED);
    assert.equal(db.newsQueries().length - before, 2, 'a public feed: one question (the page and the pinned cards), the second visitor is answered from the cache');
  });
});
