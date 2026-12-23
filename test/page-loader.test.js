import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const read = (file) => readFileSync(`${root}${file}`, 'utf8');
const version = JSON.parse(read('package.json')).version;
const html = read('public/index.html');
const css = read(`public/reader/styles.v${version}.css`);
const app = read(`public/reader/app.v${version}.js`);

test('the startup loader is first in the body, uses the double-ring spinner and announces the news status without inline code', () => {
  const body = html.slice(html.indexOf('<body>'));
  assert.match(body, /^<body>\s*<div class="startup-loader" id="startup-loader" role="status" aria-live="polite">\s*<div class="startup-spinner" aria-hidden="true"><\/div>\s*<span class="startup-loader-text">در حال بارگذاری اخبار پیام‌نور/);
  const layer = body.slice(0, body.indexOf('<div id="unsupported-screen-blocker"'));
  assert.ok(!/loader-spiral|\sstyle=|\sonload=|<script/.test(layer));
  assert.ok(html.indexOf(`/reader/styles.v${version}.css`) < html.indexOf('<body>'), 'the stylesheet is in the head, so the loader is styled from first paint');
});

test('the startup loader uses the RadioDash colors, concentric rings, soft fade and reduced-motion fallback', () => {
  assert.match(css, /\.startup-loader\{[^}]*position:fixed;inset:0;z-index:2147483647;[^}]*background:#0c1224;[^}]*transition:opacity \.35s ease,visibility \.35s ease\}/);
  assert.match(css, /\.startup-loader\.is-hidden\{opacity:0;visibility:hidden;pointer-events:none\}/);
  assert.match(css, /\.startup-spinner\{[^}]*width:58px;height:58px;[^}]*animation:startup-spin \.95s linear infinite\}/);
  assert.match(css, /\.startup-spinner::after\{[^}]*inset:9px;[^}]*animation:startup-spin \.7s linear infinite reverse\}/);
  assert.match(css, /@keyframes startup-spin\{to\{transform:rotate\(1turn\)\}\}/);
  assert.match(css, /@media\(prefers-reduced-motion:reduce\)\{\.startup-spinner\{animation:startup-spin 2\.5s linear infinite!important\}/);
  assert.doesNotMatch(css, /\.page-loader|loader-failsafe/);
});

test('the loader waits for window load and initial data, then always releases within 15 seconds', () => {
  assert.match(app, /const STARTUP_LOADER_TIMEOUT_MS = 15000/);
  assert.match(app, /let startupWindowLoaded = document\.readyState === 'complete'/);
  assert.match(app, /window\.addEventListener\('load',[\s\S]*?startupWindowLoaded = true;[\s\S]*?maybeHideStartupLoader\(\)/);
  assert.match(app, /function markStartupDataReady\(\)[\s\S]*?startupFeedsReady = true;[\s\S]*?maybeHideStartupLoader\(\)/);
  assert.match(app, /setTimeout\(\(\) => \{\s*startupWindowLoaded = true;\s*startupFeedsReady = true;\s*void maybeHideStartupLoader\(\{ force: true \}\);\s*\}, STARTUP_LOADER_TIMEOUT_MS\)/);
  assert.match(app, /Promise\.all\(\[document\.fonts\?\.ready, serverTimeReady, accountReady/);
  assert.match(app, /if \(isFirstPage\) \{ queueFreshCheck\(\); markStartupDataReady\(\); \}/);
  assert.match(app, /markStartupDataReady\(\); \/\/ the error message is on screen/);
  assert.match(app, /else openPicker\(\);\s*markStartupDataReady\(\);/);
  assert.match(app, /ارتباط با سرور برقرار نشد[^\n]*\n\s*markStartupDataReady\(\);/);
  assert.match(app, /\} finally \{\s*if \(initial\) markStartupDataReady\(\);/);
  assert.match(app, /if \(startupLoaderDismissed \|\| !startupWindowLoaded \|\| !startupFeedsReady \|\| !startupLoaderEl\) return;\s*startupLoaderDismissed = true;/, 'idempotent');
  assert.ok(app.includes("startupLoaderEl.classList.add('is-hidden')"));
});

test('unsupported small screens show only a permanent full-screen notice, without an app escape or dismiss control', () => {
  assert.match(html, /<div id="unsupported-screen-blocker" class="unsupported-screen-blocker" role="alert" aria-live="assertive">/);
  assert.match(html, /در این اندازهٔ صفحه‌نمایش کار نمی‌کند[\s\S]*گوشی بزرگ‌تر یا رایانه وارد شوید/);
  const blocker = html.slice(html.indexOf('id="unsupported-screen-blocker"'), html.indexOf('</div>', html.indexOf('id="unsupported-screen-blocker"')));
  assert.ok(!/<button|<a\b/.test(blocker), 'the blocking message offers no close or bypass control');
  assert.match(css, /@media\(max-width:379px\)\{\s*body>\*:not\(#unsupported-screen-blocker\)\{visibility:hidden!important\}\s*#unsupported-screen-blocker\{[^}]*position:fixed;inset:0;z-index:10000;[^}]*display:grid/);
  assert.match(css, /\.unsupported-screen-blocker\{display:none\}/, 'normal-sized screens do not see the blocker');
  assert.ok(!app.includes('smallScreenNotice'), 'the blocker is CSS-only and cannot be dismissed or delayed by JavaScript');
});
