import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const version = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
import {
  REMEMBER_TTL_SECONDS,
  SESSION_TTL_SECONDS,
  cookieName,
  cookieOptions,
  createPendingStore,
  createSession,
  isMobileUserAgent,
} from '../src/auth/sessions.js';

test('mobile detection: phones yes, desktop browsers no', () => {
  assert.equal(isMobileUserAgent('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148'), true);
  assert.equal(isMobileUserAgent('Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36'), true);
  assert.equal(isMobileUserAgent('Mozilla/5.0 (Linux; Android 15; Pixel 9 Build/AP3A.241005.015) AppleWebKit/537.36 Version/4.0 Chrome/130.0.0.0 Safari/537.36'), true, 'Android WebViews without the Mobile token still get the device option');
  assert.equal(isMobileUserAgent('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15'), false);
  assert.equal(isMobileUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/120 Safari/537.36'), false);
  assert.equal(isMobileUserAgent(''), false);
  assert.equal(isMobileUserAgent(undefined), false);
});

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

test('the mobile login checkbox is opt-in, sends its selection, and says device', () => {
  const html = readFileSync(new URL('../public/dashboard/index.html', import.meta.url), 'utf8');
  const dashboard = readFileSync(new URL(`../public/dashboard/dashboard.v${version}.js`, import.meta.url), 'utf8');
  assert.match(html, /<input type="checkbox" name="remember"\s*\/>/);
  assert.ok(!/<input type="checkbox" name="remember"[^>]*checked/.test(html), 'remember is off by default');
  assert.match(html, /مرا به خاطر بسپار \(فقط روی\s*این دستگاه\)/);
  assert.match(dashboard, /remember: isMobileDevice\(\) && form\.elements\.remember\.checked/);
  assert.match(dashboard, /\/Android\|iPhone\|iPod/);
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
