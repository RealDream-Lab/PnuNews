import assert from 'node:assert/strict';
import http from 'node:http';
import { access, mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import express from 'express';
import { hashToken } from '../src/auth/sessions.js';
import { canCreateUser, canManageAdvertisements, canTargetAdvertisementRegion } from '../src/auth/policy.js';
import { createAdvertisementAdminRouter, createAdvertisementPublicRouter, normalizeAdvertisementUrl } from '../src/routes/advertisements.js';
import { createAdminRouter } from '../src/routes/admin.js';

const CONFIG = { publicUrl: 'https://news.example.ir', nodeEnv: 'test', trustProxy: false, push: {} };
const REGIONS = [
  { id: 1, parent_id: null, type: 'country', name: 'کشور', sort_order: 0 },
  { id: 10, parent_id: 1, type: 'province', name: 'استان', sort_order: 1 },
  { id: 100, parent_id: 10, type: 'city', name: 'شهر', sort_order: 1 },
];
const CAMPAIGN = {
  id: 5, title: 'خدمات', public_label: 'پیشنهاد ویژه', summary: 'متن کوتاه', advertiser_name: 'شرکت محرمانه', target_url: 'https://advertiser.example/path',
  starts_at: new Date('2026-12-19T20:30:00.000Z'), ends_at: new Date('2026-12-31T20:30:00.000Z'), weight: 4,
  active: 1, cover_stored_name: null, cover_width: null, cover_height: null, cover_dominant_color: null,
  impressions: 3, clicks: 2, created_at: new Date('2026-12-19T10:00:00.000Z'), updated_at: new Date('2026-12-19T10:00:00.000Z'),
};

function authenticatedPool(role = 'super_admin') {
  const user = { id: 7, username: 'ads', full_name: 'مدیر تبلیغات', role, region_id: 1, is_active: 1, must_change_password: 0, remember: 0 };
  const log = [];
  const connection = {
    beginTransaction: async () => log.push('BEGIN'), commit: async () => log.push('COMMIT'), rollback: async () => log.push('ROLLBACK'), release() {},
    execute: async (sql, params = []) => {
      log.push({ sql: sql.replace(/\s+/g, ' ').trim(), params });
      if (sql.includes('INSERT INTO advertisements')) return [{ insertId: 5 }];
      if (sql.includes('SELECT id, cover_stored_name FROM advertisements WHERE id = ?')) return [[{ id: 5, cover_stored_name: null }]];
      if (sql.includes('SELECT * FROM advertisements WHERE id = ?')) return [[CAMPAIGN]];
      if (sql.includes('SELECT region_id FROM advertisement_targets')) return [[{ region_id: 1 }]];
      return [{ affectedRows: 1 }];
    },
  };
  return {
    log, connection,
    execute: async (sql, params = []) => {
      log.push({ sql: sql.replace(/\s+/g, ' ').trim(), params });
      if (sql.includes('FROM sessions s JOIN users u')) return [[user]];
      if (sql.includes('SELECT * FROM advertisements WHERE id = ?')) return [[CAMPAIGN]];
      if (sql.includes('SELECT region_id FROM advertisement_targets')) return [[{ region_id: 1 }]];
      return [{ affectedRows: 1 }];
    },
    query: async (sql, params = []) => {
      log.push({ sql: sql.replace(/\s+/g, ' ').trim(), params });
      if (sql.includes('FROM regions WHERE type')) return [REGIONS.filter((region) => region.type === 'country' || region.type === 'province')];
      if (sql.includes('FROM regions WHERE id IN')) return [params[0].map((id) => REGIONS.find((region) => region.id === id)).filter(Boolean)];
      if (sql.includes('FROM advertisements a')) return [[CAMPAIGN]];
      if (sql.includes('FROM advertisement_targets WHERE advertisement_id IN')) return [[{ advertisement_id: 5, region_id: 1 }]];
      return [[]];
    },
    getConnection: async () => connection,
  };
}

async function serve(app, callback) {
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try { await callback(`http://127.0.0.1:${server.address().port}`); }
  finally { server.close(); server.closeAllConnections?.(); }
}


test('advertisement cover uploads explicitly skip the watermark', () => {
  const routerSource = readFileSync(new URL('../src/routes/advertisements.js', import.meta.url), 'utf8');
  assert.match(routerSource, /processImage\(file\.temporaryPath, root, \{ kind: 'cover', now: new Date\(clock\(\)\), watermark: false \}\)/);
});

test('advertising role can target the country and provinces only; only super admin may create it', () => {
  const manager = { role: 'advertising_manager' };
  const superAdmin = { role: 'super_admin' };
  assert.equal(canManageAdvertisements(manager), true);
  assert.equal(canManageAdvertisements({ role: 'country_admin' }), false);
  assert.equal(canTargetAdvertisementRegion(manager, REGIONS[0]), true);
  assert.equal(canTargetAdvertisementRegion(manager, REGIONS[1]), true);
  assert.equal(canTargetAdvertisementRegion(manager, REGIONS[2]), false);
  assert.equal(canTargetAdvertisementRegion(superAdmin, REGIONS[2]), false);
  assert.equal(canCreateUser(superAdmin, 'advertising_manager', REGIONS[0], REGIONS), true);
  assert.equal(canCreateUser(manager, 'city_admin', REGIONS[2], REGIONS), false);
});

test('destination URLs allow same-site paths and public HTTP(S), but reject script, credentials, protocol-relative and private hosts', () => {
  assert.equal(normalizeAdvertisementUrl('/n/12?from=ad', CONFIG.publicUrl), '/n/12?from=ad');
  assert.equal(normalizeAdvertisementUrl('https://advertiser.example/path', CONFIG.publicUrl), 'https://advertiser.example/path');
  for (const url of ['javascript:alert(1)', '//evil.example/path', 'https://user:pass@evil.example/', 'http://127.0.0.1/a', 'https://service.local/a', 'https://evil.example\\@news.example.ir/']) {
    assert.equal(normalizeAdvertisementUrl(url, CONFIG.publicUrl), null, url);
  }
});

test('admin contract returns advertiser identity only to authorized admins and allows geographic manager targeting', async () => {
  const pool = authenticatedPool('super_admin');
  const app = express();
  app.use(express.json());
  app.use('/api/admin/advertisements', createAdvertisementAdminRouter({ pool, config: CONFIG, uploadRoot: '/tmp/pnunews-ad-test' }));
  await serve(app, async (base) => {
    const response = await fetch(`${base}/api/admin/advertisements`, { headers: { cookie: 'pnu_session=test-token' } });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.items[0].advertiser_name, 'شرکت محرمانه');
    assert.deepEqual(body.regions.map((region) => region.id), [1, 10]);
    assert.equal(body.items[0].impressions, 3);

    const managerPool = authenticatedPool('advertising_manager');
    const managerApp = express();
    managerApp.use(express.json());
    managerApp.use('/api/admin/advertisements', createAdvertisementAdminRouter({ pool: managerPool, config: CONFIG, uploadRoot: '/tmp/pnunews-ad-test' }));
    await serve(managerApp, async (managerBase) => {
      const scopedResponse = await fetch(`${managerBase}/api/admin/advertisements`, { headers: { cookie: 'pnu_session=test-token' } });
      assert.equal(scopedResponse.status, 200);
      const scoped = await scopedResponse.json();
      assert.deepEqual(scoped.regions.map((region) => region.id), [1, 10]);
      const body = {
        title: 'عنوان کمپین', public_label: '', advertiser_name: 'نام', target_url: '/n/1',
        starts_at: '2026-12-20T00:00:00Z', ends_at: '2026-12-31T00:00:00Z', weight: 1, active: true, target_region_ids: [10],
      };
      const created = await fetch(`${managerBase}/api/admin/advertisements`, { method: 'POST', headers: { cookie: 'pnu_session=test-token', 'content-type': 'application/json' }, body: JSON.stringify(body) });
      assert.equal(created.status, 201);
      assert.ok(managerPool.log.some((entry) => entry.sql?.includes('INSERT INTO advertisements') && entry.params?.[0] === 'عنوان کمپین' && entry.params?.[1] === '' && entry.params?.[2] === ''));
      const cityTarget = await fetch(`${managerBase}/api/admin/advertisements`, { method: 'POST', headers: { cookie: 'pnu_session=test-token', 'content-type': 'application/json' }, body: JSON.stringify({ ...body, target_region_ids: [100] }) });
      assert.equal(cityTarget.status, 400);
    });
  });
});

test('admin create uses strict ISO UTC fields, direct activation, scoped regions and a campaign audit', async () => {
  const pool = authenticatedPool('super_admin');
  const app = express();
  app.use(express.json());
  app.use('/api/admin/advertisements', createAdvertisementAdminRouter({ pool, config: CONFIG, uploadRoot: '/tmp/pnunews-ad-test' }));
  await serve(app, async (base) => {
    const body = {
      title: 'خدمات', summary: 'متن کوتاه', advertiser_name: 'نام خصوصی', target_url: '/n/12',
      starts_at: '2026-12-20T00:00:00.000Z', ends_at: '2026-12-31T00:00:00Z', weight: 4, active: true, target_region_ids: [1],
    };
    const response = await fetch(`${base}/api/admin/advertisements`, { method: 'POST', headers: { cookie: 'pnu_session=test-token', 'content-type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal(response.status, 201);
    assert.equal((await response.json()).item.advertiser_name, 'شرکت محرمانه');
    assert.ok(pool.log.some((entry) => entry.sql?.includes('INSERT INTO audit_log') && entry.params?.[1] === 'advertisement.create'));
    assert.ok(pool.log.includes('COMMIT'));

    const bad = await fetch(`${base}/api/admin/advertisements`, { method: 'POST', headers: { cookie: 'pnu_session=test-token', 'content-type': 'application/json' }, body: JSON.stringify({ ...body, starts_at: '2026-02-30T00:00:00Z' }) });
    assert.equal(bad.status, 400);
    const missingTitle = await fetch(`${base}/api/admin/advertisements`, { method: 'POST', headers: { cookie: 'pnu_session=test-token', 'content-type': 'application/json' }, body: JSON.stringify({ ...body, title: '  ' }) });
    assert.equal(missingTitle.status, 400);
  });
});

test('advertisements can be permanently deleted with cascade audit and cover cleanup', async () => {
  const pool = authenticatedPool();
  const app = express();
  app.use(express.json());
  app.use('/api/admin/advertisements', createAdvertisementAdminRouter({ pool, config: CONFIG, uploadRoot: '/tmp/pnunews-ad-test' }));
  await serve(app, async (base) => {
    const response = await fetch(`${base}/api/admin/advertisements/5`, { method: 'DELETE', headers: { cookie: 'pnu_session=test-token' } });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).ok, true);
    assert.ok(pool.log.some((entry) => entry.sql?.includes('DELETE FROM advertisements WHERE id = ?')));
    assert.ok(pool.log.some((entry) => entry.sql?.includes('INSERT INTO audit_log') && entry.params?.[1] === 'advertisement.delete'));
    assert.ok(pool.log.includes('COMMIT'));
  });
});

test('deleted-news cleanup previews real attachment files, deletes rows transactionally, and reports physical removals', async () => {
  const uploadRoot = await mkdtemp(path.join(os.tmpdir(), 'pnunews-cleanup-'));
  const attachments = [
    { stored_name: 'files/old-document', kind: 'file' },
    { stored_name: 'img/2026/12/old-image', kind: 'cover' },
  ];
  const paths = [
    'files/old-document',
    'img/2026/12/old-image-400.webp',
    'img/2026/12/old-image-800.webp',
    'img/2026/12/old-image-1280.webp',
    'img/2026/12/old-image.watermark-v1',
  ];
  for (const relative of paths) {
    const absolute = path.join(uploadRoot, relative);
    await mkdir(path.dirname(absolute), { recursive: true });
    await writeFile(absolute, 'test');
  }
  const log = [];
  const user = { id: 7, role: 'super_admin', region_id: 1, is_active: 1, must_change_password: 0, remember: 0 };
  const connection = {
    beginTransaction: async () => log.push('BEGIN'), commit: async () => log.push('COMMIT'), rollback: async () => log.push('ROLLBACK'), release() {},
    execute: async (sql, params = []) => {
      const normalized = sql.replace(/\s+/g, ' ').trim();
      log.push({ sql: normalized, params });
      if (normalized.includes('SELECT id FROM news WHERE deleted_at')) return [[{ id: 91 }]];
      if (normalized.includes('SELECT a.stored_name')) return [attachments];
      if (normalized.startsWith('DELETE FROM news')) return [{ affectedRows: 1 }];
      return [{ affectedRows: 1 }];
    },
  };
  const pool = {
    execute: async (sql, params = []) => {
      log.push({ sql: sql.replace(/\s+/g, ' ').trim(), params });
      if (sql.includes('FROM sessions s JOIN users u')) return [[user]];
      return [{ affectedRows: 1 }];
    },
    query: async (sql) => {
      if (sql.includes('COUNT(*) AS total FROM news')) return [[{ total: 1 }]];
      if (sql.includes('SELECT a.stored_name')) return [attachments];
      return [[]];
    },
    getConnection: async () => connection,
  };
  const app = express();
  app.use(express.json());
  app.use('/api/admin', createAdminRouter({ pool, config: CONFIG, uploadRoot }));
  try {
    await serve(app, async (base) => {
      const headers = { cookie: 'pnu_session=test-token' };
      const preview = await fetch(`${base}/api/admin/cleanup/deleted-news`, { headers });
      assert.equal(preview.status, 200);
      assert.deepEqual(await preview.json(), { news_count: 1, attachments_count: 2, files_count: 5 });
      const response = await fetch(`${base}/api/admin/cleanup/deleted-news`, {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({ confirm: true, news_count: 1, attachments_count: 2, files_count: 5 }),
      });
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { ok: true, news_deleted: 1, attachments_deleted: 2, files_deleted: 5, files_failed: 0 });
      assert.ok(log.includes('BEGIN'));
      assert.ok(log.includes('COMMIT'));
      assert.ok(log.some((entry) => entry.sql?.startsWith('DELETE FROM news')));
      assert.ok(log.some((entry) => entry.sql?.includes('INSERT INTO audit_log') && entry.params?.[1] === 'news.cleanup_deleted'));
      for (const relative of paths) await assert.rejects(access(path.join(uploadRoot, relative)));
    });
  } finally {
    await rm(uploadRoot, { recursive: true, force: true });
  }
});

test('advertisement rate limiting does not include media or other root-level requests', async () => {
  const app = express();
  app.use(express.json());
  app.use(createAdvertisementPublicRouter({ pool: {}, config: CONFIG }));
  app.get('/media/test-image.webp', (request, response) => response.type('image/webp').send('image'));

  await serve(app, async (base) => {
    const image = await fetch(`${base}/media/test-image.webp`);
    assert.equal(image.status, 200);
    assert.equal(image.headers.get('ratelimit-limit'), null);

    const advertisement = await fetch(`${base}/api/public/ads`);
    assert.equal(advertisement.status, 400);
    assert.equal(advertisement.headers.get('ratelimit-limit'), '120');
  });
});

test('public ads return every active campaign for repeatable client-side weighted placement', async () => {
  const queries = [];
  const pool = {
    async query(sql, params) {
      queries.push({ sql, params });
      if (sql.includes('SELECT DISTINCT a.id')) return [[CAMPAIGN]];
      return [[]];
    },
    async execute(sql, params) {
      queries.push({ sql, params });
      if (sql.includes('SELECT city.id AS city_id')) return [[{ city_id: 100, province_id: 10, country_id: 1 }]];
      return [{ affectedRows: 1 }];
    },
  };
  const app = express();
  app.use(express.json());
  app.use(createAdvertisementPublicRouter({ pool, config: CONFIG }));
  await serve(app, async (base) => {
    const sessionToken = 'tab_session_token_123456';
    const response = await fetch(`${base}/api/public/ads?city=100&session_token=${sessionToken}`);
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.deepEqual(body.items.map((item) => item.id), [5]);
    assert.equal(body.items[0].weight, 4);
    assert.equal(body.items[0].public_label, 'پیشنهاد ویژه');
    assert.equal(body.items[0].impressions, 3);
    assert.equal(body.items[0].clicks, 2);
    assert.equal(body.items[0].ends_at, CAMPAIGN.ends_at.toISOString());
    assert.equal(body.items[0].click_url, '/api/public/ads/5/click');
    assert.ok(!JSON.stringify(body).includes('شرکت محرمانه'));
    const eligibleQuery = queries.find(({ sql }) => sql.includes('SELECT DISTINCT a.id'));
    assert.deepEqual(eligibleQuery.params, [[100, 10, 1]]);
    assert.match(eligibleQuery.sql, /a\.active = 1 AND a\.starts_at <= UTC_TIMESTAMP\(\) AND a\.ends_at > UTC_TIMESTAMP\(\)/);
    assert.match(eligibleQuery.sql, /a\.impressions, a\.clicks/);
    assert.doesNotMatch(eligibleQuery.sql, /advertisement_impressions seen/);
    assert.doesNotMatch(eligibleQuery.sql, /news|category|search/i);
  });
});

test('impressions hash the session token and deduplicate, while click endpoint counts and redirects safely', async () => {
  const countedImpressions = new Set();
  const calls = [];
  const connection = {
    async beginTransaction() {}, async commit() {}, async rollback() {}, release() {},
    async execute(sql, params) {
      calls.push({ sql: sql.replace(/\s+/g, ' ').trim(), params });
      if (sql.includes('INSERT IGNORE INTO advertisement_impressions')) {
        const key = `${params[1]}:${params[0].toString('hex')}`;
        if (countedImpressions.has(key)) return [{ affectedRows: 0 }];
        countedImpressions.add(key);
        return [{ affectedRows: 1 }];
      }
      return [{ affectedRows: 1 }];
    },
  };
  const pool = {
    getConnection: async () => connection,
    async execute(sql, params) {
      calls.push({ sql: sql.replace(/\s+/g, ' ').trim(), params });
      if (sql.includes('SELECT a.target_url')) return [[{ target_url: 'https://advertiser.example/landing' }]];
      return [{ affectedRows: 1 }];
    },
  };
  const app = express();
  app.use(express.json());
  app.use(createAdvertisementPublicRouter({ pool, config: CONFIG }));
  await serve(app, async (base) => {
    const token = 'tab_session_token_123456';
    const post = () => fetch(`${base}/api/public/ads/5/impression`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ session_token: token }) });
    assert.equal((await post()).status, 200);
    const insert = calls.find(({ sql }) => sql.includes('INSERT IGNORE INTO advertisement_impressions'));
    assert.deepEqual(insert.params[0], hashToken(token));
    assert.ok(calls.some(({ sql }) => sql.includes('impressions = impressions + 1')));
    const before = calls.filter(({ sql }) => sql.includes('impressions = impressions + 1')).length;
    assert.equal((await post()).status, 200);
    assert.equal(calls.filter(({ sql }) => sql.includes('impressions = impressions + 1')).length, before);

    const click = await fetch(`${base}/api/public/ads/5/click`, { redirect: 'manual' });
    assert.equal(click.status, 302);
    assert.equal(click.headers.get('location'), 'https://advertiser.example/landing');
    assert.ok(calls.some(({ sql }) => sql.includes('clicks = clicks + 1')));
    assert.equal((await fetch(`${base}/api/public/ads/5/impression`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ session_token: 'short' }) })).status, 400);
  });
});

test('advertising manager cannot use the existing general admin API', async () => {
  const pool = authenticatedPool('advertising_manager');
  const app = express();
  app.use('/api/admin', createAdminRouter({ pool, config: CONFIG, uploadRoot: '/tmp/pnunews-ad-test' }));
  await serve(app, async (base) => {
    const response = await fetch(`${base}/api/admin/stats`, { headers: { cookie: 'pnu_session=test-token' } });
    assert.equal(response.status, 403);
    assert.equal(pool.log.some((entry) => entry.sql?.includes('FROM news n')), false);
  });
});
