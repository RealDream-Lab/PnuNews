import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { createPublicRouter } from '../src/routes/public.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const version = JSON.parse(readFileSync(`${root}package.json`, 'utf8')).version;
const app = readFileSync(`${root}public/reader/app.v${version}.js`, 'utf8');
const css = readFileSync(`${root}public/reader/styles.v${version}.css`, 'utf8');
const calendar = app.slice(app.indexOf('// ---------- Calendar card'), app.indexOf('function openPrayerGate()'));

test('the server tells its time, uncached, and nothing else', async () => {
  const clock = { now: Date.UTC(2026, 4, 16, 8, 30) };
  const site = express();
  site.use(createPublicRouter({ pool: { query: async () => [[], []], execute: async () => [[], []] }, config: { publicUrl: 'https://news.example.ir' }, events: new EventEmitter(), staticAssets: null, clock: () => clock.now }));
  const server = http.createServer(site);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const answer = await new Promise((resolve, reject) => http.get({ host: '127.0.0.1', port: server.address().port, path: '/api/public/time' }, (res) => {
      let text = '';
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, json: JSON.parse(text) }));
    }).on('error', reject));
    assert.equal(answer.status, 200);
    assert.deepEqual(answer.json, { now: clock.now });
    assert.equal(answer.headers['cache-control'], 'no-store');
  } finally {
    server.close();
    server.closeAllConnections?.();
  }
});

test('the three lines: weekday, Jalali date like «۲۶ اردیبهشت ۱۴۰۵», and the hour, minute and second in Iran, whatever the phone\'s zone', () => {
  const formats = new Function(`${calendar.slice(calendar.indexOf('const WEEKDAY_FORMAT'), calendar.indexOf('let serverOffset'))}\nreturn { WEEKDAY_FORMAT, JALALI_FORMAT, CLOCK_FORMAT };`)();
  const instant = new Date(Date.UTC(2026, 4, 16, 8, 30)); // 12:00 in Tehran, a Saturday
  assert.equal(formats.WEEKDAY_FORMAT.format(instant), 'شنبه');
  assert.equal(formats.JALALI_FORMAT.format(instant), '۲۶ اردیبهشت ۱۴۰۵');
  assert.equal(formats.CLOCK_FORMAT.format(instant), '۱۲:۰۰:۰۰');
  const lateEvening = new Date(Date.UTC(2026, 4, 16, 21, 15)); // already the next day in Tehran
  assert.equal(formats.JALALI_FORMAT.format(lateEvening), '۲۷ اردیبهشت ۱۴۰۵');
  assert.equal(formats.WEEKDAY_FORMAT.format(lateEvening), 'یکشنبه');
  assert.equal((calendar.match(/timeZone: 'Asia\/Tehran'/g) ?? []).length, 3, 'all three in Tehran time');
});

test('the card shows the server\'s time: hidden until the server has answered, repainted on the minute, re-asked when the page comes back', () => {
  assert.match(calendar, /let serverOffset = null;/);
  assert.match(calendar, /if \(serverOffset === null\) return false;/);
  assert.match(calendar, /const now = new Date\(serverNow\(\)\);/, 'never the phone\'s own clock directly');
  assert.ok(!/new Date\(\)|Date\.now\(\)\)\s*;?\s*\n\s*calendarNode/.test(calendar.replace(/const serverNow = .*\n/, '')), 'no other reading of the phone clock for the card');
  assert.match(calendar, /second: '2-digit'/, 'the visible clock includes seconds');
  assert.match(calendar, /clock\.textContent = CLOCK_FORMAT\.format\(tickNow\)/, 'the one-second tick updates only the clock text');
  assert.match(calendar, /tickNow\.getSeconds\(\) === 0/, 'date and prayer cards refresh at the minute boundary');
  assert.match(calendar, /if \(document\.hidden\) return;/, 'the timer stops in the background');
  assert.match(calendar, /1000 - \(serverNow\(\) % 1000\) \+ 50/, 'the clock tick is aligned to the server second');
  assert.match(calendar, /fetch\('\/api\/public\/time', \{ cache: 'no-store' \}\)/);
  assert.match(calendar, /serverOffset = now \+ \(Date\.now\(\) - asked\) \/ 2 - Date\.now\(\);/);
  assert.match(calendar, /document\.addEventListener\('visibilitychange', \(\) => \{ if \(!document\.hidden\) syncServerTime\(\); \}\);/);
});

test('the strip order: the account card, then the calendar, then the prayer card, then the news', () => {
  assert.match(app, /const showPrayer = prayerPointer\.matches && prefs\.prayer && prayerView && prayerView\.kind !== 'location';/);
  assert.match(app, /const cards = \[showAccount && accountButton, showCalendar && calendarNode, showPrayer && prayerNode\]\.filter\(Boolean\);/);
  assert.match(app, /pinnedStrip\.insertBefore\(node, pinnedStrip\.children\[index\] \?\? null\)/);
  assert.match(app, /pinnedStrip\.hidden = !\(cards\.length \|\| pinnedStrip\.querySelector\('\[data-news-id\]'\)\);/);
});

test('the card looks like its neighbours: three lines, as wide as the longest one', () => {
  for (const cls of ['calendar-line', 'calendar-date', 'calendar-time']) assert.ok(calendar.includes(`class="${cls}"`), cls);
  assert.match(css, /\.calendar-card\{[^}]*width:max-content;min-width:9\.5rem;max-width:min\(22rem,88%\)/);
  assert.match(calendar, /<bdi dir="ltr">\$\{escapeHtml\(CLOCK_FORMAT\.format\(now\)\)\}<\/bdi>/);
});

test('the compact calendar follows the main card and keeps weekday right, live time centered, and Jalali date left', () => {
  const html = readFileSync(`${root}public/index.html`, 'utf8');
  assert.match(html, /<header class="site-header">[\s\S]*id="calendar-compact"[\s\S]*<\/header>/, 'the compact bar is anchored inside the sticky header');
  assert.match(html, /id="calendar-compact" class="calendar-compact" dir="rtl"[^>]*aria-hidden="true"/);
  for (const cls of ['calendar-compact-weekday', 'calendar-compact-time', 'calendar-compact-date']) assert.ok(html.includes(`class="${cls}"`), cls);
  assert.match(html, /calendar-compact-time"><bdi dir="ltr"><\/bdi>/);
  assert.match(calendar, /paintCompactCalendar\(now\);/);
  assert.match(calendar, /paintCompactCalendar\(tickNow\);/, 'the compact time uses the exact same server-aligned second tick');
  assert.match(calendar, /if \(hasLayout && !app\.hidden && horizontal && rect\.bottom > headerBottom && rect\.top < window\.innerHeight\) calendarWasVisible = true;/, 'it must first have actually been in view');
  assert.match(calendar, /calendarWasVisible && hasLayout && !app\.hidden && window\.scrollY > 0 && rect\.bottom <= headerBottom/, 'it appears only after the original card has scrolled above the sticky header');
  assert.match(calendar, /const headerBottom = siteHeader\?\.getBoundingClientRect\(\)\.bottom \?\? 0;/, 'it measures the current lower edge of the sticky header before positioning the compact bar');
  assert.match(calendar, /if \(siteHeader\) observer\.observe\(siteHeader\);/, 'it tracks the responsive sticky header height');
  assert.match(calendar, /observer\.observe\(calendarNode\);/, 'it recalculates when the main card changes size');
  assert.match(css, /\.header-inner\{[^}]*min-height:42px/);
  assert.match(css, /\.calendar-compact\{[^}]*position:absolute;inset-block-start:100%/);
  assert.match(css, /\.calendar-compact\.is-visible\{[^}]*opacity:1;visibility:visible/);
  assert.match(css, /\.calendar-compact\{[^}]*transition:opacity \.24s ease,transform \.38s cubic-bezier\(\.2,\.75,\.25,1\),visibility 0s linear \.38s/);
  assert.ok(css.includes('calc((100vw - 1120px)/2 + var(--pad))'), 'the weekday and date align with the centered three-column feed edges');
  assert.match(css, /@media\(prefers-reduced-motion:reduce\)\{\.calendar-compact\{transition:none;transform:none\}\}/);
});

test('the calendar card is part of the first screen: the loading layer and the first strip wait for the server time, so nothing pops in after the loader', () => {
  // the gate is defined at the very top, before the startup loader can hide
  assert.ok(app.indexOf('const serverTimeReady = new Promise') > 0 && app.indexOf('const serverTimeReady = new Promise') < app.indexOf('async function maybeHideStartupLoader('));
  assert.match(app, /Promise\.all\(\[document\.fonts\?\.ready, serverTimeReady, accountReady, \.\.\.pictures\.map\(settle\)\]\),\s*new Promise\(\(resolve\) => setTimeout\(resolve, 1800\)\)/, 'the layer waits for server time and account state, but never longer than for fonts and pictures');
  assert.match(app, /await Promise\.race\(\[Promise\.all\(\[prayerReady, serverTimeReady, accountReady\]\), new Promise\(\(resolve\) => setTimeout\(resolve, 1500\)\)\]\);\s*pinnedStrip\.hidden = !pinned\.length;/, 'the first strip is built after the time and account check or bounded wait');
  const sync = app.slice(app.indexOf('async function syncServerTime()'), app.indexOf('syncServerTime();\ndocument.addEventListener'));
  assert.match(sync, /\} catch \{[^}]*\}\s*resolveServerTime\(\);[^\n]*\n\s*refreshPrayerCountdown\(\);\n\s*syncPrayerCard\(\);/, 'an answer and a failure both open the gate and refresh the prayer time');
  assert.ok(!/return;/.test(sync), 'no early exit can skip the gate');
});
