import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const version = JSON.parse(readFileSync(`${root}package.json`, 'utf8')).version;
const html = readFileSync(`${root}public/index.html`, 'utf8');
const script = readFileSync(`${root}public/reader/app.v${version}.js`, 'utf8');
const styles = readFileSync(`${root}public/reader/styles.v${version}.css`, 'utf8');

test('the home page has a hidden scroll-to-top button and transition layer', () => {
  assert.match(html, /<button[^>]*id="scroll-top"[^>]*class="scroll-top"[^>]*aria-label="[^"]+"[^>]*hidden>/);
  assert.match(html, /id="scroll-top-transition" class="scroll-top-transition"[^>]*hidden>/);
  assert.match(html, /id="scroll-top-transition"[\s\S]*?class="startup-spinner"[\s\S]*?class="startup-loader-text"/);
  assert.doesNotMatch(html, /class="loader-spiral"/);
  assert.match(html, /<symbol id="icon-arrow-up"/);
  assert.ok(html.includes('href="#icon-arrow-up"'));
});

test('the button shows only on the home feed and waits for top content plus recycled-card scroll corrections', () => {
  assert.match(script, /getElementById\('scroll-top'\)/);
  assert.match(script, /button\.hidden = app\.hidden \|\| window\.scrollY < SHOW_AFTER/);
  assert.match(script, /attributeFilter: \['hidden'\]/, 'it must hide when an article replaces the feed');
  assert.match(script, /button\.addEventListener\('click', async \(\) => \{/);
  assert.match(script, /if \(returning\) return;/, 'repeated taps must not start another glide while returning');
  assert.match(script, /transition\.classList\.add\('is-visible'\)/);
  const scrollTop = script.slice(script.indexOf('function initScrollTop'), script.indexOf('initScrollTop();'));
  assert.match(scrollTop, /await glideToTop\(\{ interruptible: false \}\);\s+if \(window\.scrollY <= 2\) await waitForTopContent\(\);/);
  assert.doesNotMatch(scrollTop, /checkTopProgress/, 'the spinner must not disappear while the page is still moving toward the top');
  assert.match(scrollTop, /\.news-card img, \.pinned-card img, \.news-page img/);
  assert.match(scrollTop, /await Promise\.all\(\[document\.fonts\?\.ready, \.\.\.pictures\.map\(settle\)\]\)/, 'wait for all visible top images and fonts to settle');
  assert.doesNotMatch(scrollTop, /setTimeout\(resolve, 1800\)/, 'do not hide the spinner on a fixed timeout while top content is still loading');
  assert.match(scrollTop, /while \(stableTopFrames < 3\)/, 'wait for multiple consecutive stable frames at the top');
  assert.match(scrollTop, /if \(window\.scrollY > 0\) \{\s*window\.scrollTo\(\{ top: 0, left: 0, behavior: 'instant' \}\);\s*stableTopFrames = 0;/, 'correct any late scroll offset before removing the transition');
  assert.match(scrollTop, /else if \(restoreFrame\) stableTopFrames = 0/, 'wait while recycled feed cards can still adjust the anchor');
});

test('the button floats above the radio dock on the reader\'s end side', () => {
  assert.match(styles, /\.scroll-top\{position:fixed;[^}]*inset-inline-end:[^}]*bottom:calc\(max\(var\(--dock-height,0px\),var\(--safe-bottom,0px\)\) \+ \.75rem\)/);
  assert.match(styles, /\.scroll-top-transition\.is-visible\{opacity:1;visibility:visible/);
  assert.match(styles, /\.startup-spinner\{position:relative;width:58px;height:58px/);
  assert.match(styles, /\.scroll-top-transition\{[^}]*background:#0c1224/);
});

test('the glide survives cards being rebuilt above the reader and trackpad momentum', () => {
  const restore = script.slice(script.indexOf('function restoreRecycled'), script.indexOf('An IntersectionObserver only reports'));
  assert.match(restore, /glideShiftHook\?\.\(shift\)/, 'scroll corrections made by the card restore are reported to a running glide');
  const glide = script.slice(script.indexOf('function glideToTop'), script.indexOf("newItemsBanner.addEventListener('click'"));
  assert.match(glide, /glideShiftHook = \(shift\) => \{ offset \+= shift; \}/);
  assert.match(glide, /const onWheel = \(event\) => \{ if \(event\.deltaY > 0\) event\.preventDefault\(\); \}/, 'momentum wheel events are swallowed instead of cancelling the glide');
  assert.match(glide, /addEventListener\('wheel', onWheel, \{ passive: false \}\)/);
  assert.doesNotMatch(glide, /Math\.abs\(window\.scrollY - lastY\)/, 'a position difference is never read as the reader grabbing the page');
  assert.match(glide, /SETTLE_MS/, 'the top is held for a moment after arriving');
  assert.match(glide, /function glideToTop\(\{ interruptible = true \} = \{\}\)/);
  assert.match(script, /await glideToTop\(\{ interruptible: false \}\)/, 'scroll-to-top keeps running until it reaches the top');
});
