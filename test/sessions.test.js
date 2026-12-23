import assert from 'node:assert/strict';
import express from 'express';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createAuthRouter } from '../src/routes/auth.js';
import { hashPassword } from '../src/auth/crypto.js';
import {
  REMEMBER_TTL_SECONDS,
  SESSION_TTL_SECONDS,
  cookieName,
  cookieOptions,
  createPendingStore,
  createSession,
} from '../src/auth/sessions.js';

const version = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;


test('session cookie lasts 24 hours, or ten years only when remembered; the device cookie is gone', () => {
  const now = Date.UTC(2026, 10, 14);
  assert.equal(cookieOptions('session', 'production', now).maxAge, SESSION_TTL_SECONDS * 1000);
  assert.equal(cookieOptions('session', 'production', now, { remember: true }).maxAge, REMEMBER_TTL_SECONDS * 1000);
  assert.ok(REMEMBER_TTL_SECONDS > 365 * 24 * 60 * 60);
  assert.equal(cookieOptions('pending', 'production', now, { remember: true }).maxAge, 10 * 60 * 1000);
  assert.throws(() => cookieName('device', 'production'), TypeError);
});

test('new sessions store a 24-hour expiry by default and a long renewable expiry when remembered', async () => {
  const inserted = [];
  const pool = { execute: async (sql, values) => { inserted.push({ sql, values }); return [{ affectedRows: 1 }, []]; } };
  const request = { ip: '192.0.2.1', get: () => 'Android' };
  const now = Date.UTC(2026, 10, 14);

  const standard = await createSession(pool, 7, request, now);
  assert.equal(standard.expiresAt.getTime(), now + SESSION_TTL_SECONDS * 1000);
  assert.equal(standard.remember, false);
  assert.equal(inserted[0].values[3], 0);

  const remembered = await createSession(pool, 7, request, now, { remember: true });
  assert.equal(remembered.expiresAt.getTime(), now + REMEMBER_TTL_SECONDS * 1000);
  assert.equal(remembered.remember, true);
  assert.equal(inserted[1].values[3], 1);
});

test('the remember checkbox is available on every device, opt-in, and sends its selection', () => {
  const html = readFileSync(new URL('../public/dashboard/index.html', import.meta.url), 'utf8');
  const dashboard = readFileSync(new URL(`../public/dashboard/dashboard.v${version}.js`, import.meta.url), 'utf8');
  assert.match(html, /<label class="check-row"\s*><input type="checkbox" name="remember"\s*\/>/);
  assert.ok(!/<input type="checkbox" name="remember"[^>]*checked/.test(html), 'remember is off by default');
  assert.match(html, /مرا به خاطر بسپار \(فقط روی\s*این دستگاه\)/);
  assert.match(dashboard, /remember: form\.elements\.remember\.checked/);
  assert.doesNotMatch(dashboard, /isMobileDevice/);
});

test('login honors remember on desktop too: checked is renewable, unchecked expires after 24 hours', async () => {
  const password = 'correct-horse-battery';
  const user = {
    id: 7, username: 'admin', full_name: 'مدیر', role: 'super_admin', region_id: 1,
    password_hash: await hashPassword(password), is_active: 1, must_change_password: 0, totp_enabled: 0,
  };
  const insertedSessions = [];
  const pool = {
    async execute(sql, params = []) {
      if (sql.includes('COUNT(*) AS locked')) return [[{ locked: 0 }], []];
      if (sql.includes('FROM users WHERE username = ?')) return [[user], []];
      if (sql.includes('INSERT INTO sessions')) insertedSessions.push(params);
      return [{ affectedRows: 1 }, []];
    },
  };
  const app = express();
  app.use(express.json());
  app.use('/api/auth', createAuthRouter({ pool, config: { nodeEnv: 'production', appSecret: 'x'.repeat(64) } }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  try {
    const login = (remember) => fetch(`http://127.0.0.1:${server.address().port}/api/auth/login`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: `http://127.0.0.1:${server.address().port}`,
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/130.0.0.0 Safari/537.36',
      },
      body: JSON.stringify({ username: user.username, password, remember }),
    });

    const remembered = await login(true);
    assert.equal(remembered.status, 200);
    assert.equal((await remembered.json()).remembered, true);
    assert.match(remembered.headers.get('set-cookie'), new RegExp(`Max-Age=${REMEMBER_TTL_SECONDS}`));
    assert.equal(insertedSessions[0][3], 1);

    const regular = await login(false);
    assert.equal(regular.status, 200);
    assert.equal((await regular.json()).remembered, false);
    assert.match(regular.headers.get('set-cookie'), new RegExp(`Max-Age=${SESSION_TTL_SECONDS}`));
    assert.equal(insertedSessions[1][3], 0);
  } finally {
    server.close();
    server.closeAllConnections?.();
  }
});

test('pending login carries the remember choice to the second step', () => {
  let time = 1_000;
  const store = createPendingStore(() => time);
  const token = store.issue(7, time, { remember: true });
  assert.equal(store.get(token, time).remember, true);
  assert.equal(store.get(store.issue(8, time), time).remember, false);
  time += 11 * 60_000;
  assert.equal(store.get(token, time), null);
});
