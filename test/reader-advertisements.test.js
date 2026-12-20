import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const version = JSON.parse(readFileSync(`${root}package.json`, 'utf8')).version;
const script = readFileSync(`${root}public/reader/app.v${version}.js`, 'utf8');
const styles = readFileSync(`${root}public/reader/styles.v${version}.css`, 'utf8');
const shell = readFileSync(`${root}public/index.html`, 'utf8');
const between = (start, end) => script.slice(script.indexOf(start), script.indexOf(end, script.indexOf(start)));

test('advertisements are requested for the selected city independently of news filters', () => {
  const request = between('async function ensureAdvertisementsForCity', 'function rememberAdvertisement');
  assert.match(request, /\/api\/public\/ads\?\$\{params\}/);
  assert.match(request, /new URLSearchParams\(\{ city: String\(id\), session_token: advertisementSessionToken \}\)/);
  assert.doesNotMatch(request, /category|cityTag|searchTokens/);
  assert.match(script, /const AD_SEEN_IDS_KEY = 'pnu\.ad-seen'/);
  assert.match(script, /sessionStorage\.setItem\(AD_SEEN_IDS_KEY/);
});

test('ads are inserted after randomized 4–7 organic news cards and are not news/search entries', () => {
  assert.match(script, /function randomAdInterval\(\) \{ return 4 \+ Math\.floor\(Math\.random\(\) \* 4\); \}/);
  const insert = between('function insertAdvertisementAfter', 'function findCity');
  assert.match(insert, /state\.organicCardsSinceAd \+= 1/);
  assert.match(insert, /state\.organicCardsSinceAd < state\.nextAdAfter/);
  assert.match(insert, /newsNode\.after\(node\)/);
  assert.match(insert, /if \(!hasFollowingNews\) return null/);
  assert.match(insert, /rememberAdvertisement\(item\.id\)/);
  const search = between('function applySearchFilter', 'Cards recycled off the top');
  assert.match(search, /article\.news-card/);
  assert.doesNotMatch(search, /ad-card/);
  assert.match(script, /const entry = \{ id: item\.id, node, item, sig: itemSignature\(item\), advertisement: null, adNode: null \}/);
});

test('ad cards omit blank titles and translucent title strips, show campaign stats, and preserve safe links', () => {
  const markup = between('function advertisementMarkup', 'function createAdvertisementNode');
  assert.match(markup, /<span class="card-kicker ad-label">تبلیغ<\/span>/);
  assert.match(markup, /const title = String\(item\.title \?\? ''\)\.trim\(\)/);
  assert.match(markup, /cover && title[\s\S]*?card-meta-overlay/);
  assert.match(markup, /const heading = title && !\(cover && title\)/);
  assert.match(markup, /item\.summary \? `<p class="card-summary">/);
  assert.match(markup, /item\.impressions/);
  assert.match(markup, /item\.clicks/);
  assert.match(markup, /#icon-eye/);
  assert.match(markup, /#icon-click/);
  assert.match(shell, /<symbol id="icon-click"/);
  assert.match(markup, /new URL\(item\.target_url, location\.href\)\.origin !== location\.origin/);
  assert.match(markup, /target="_blank" rel="noopener noreferrer"/);
  assert.match(markup, /href="\$\{escapeHtml\(item\.click_url\)\}"/);
  assert.doesNotMatch(markup, /advertiser_name/);
});

test('impressions require at least 50% visibility for one second and are deduplicated by tab token', () => {
  assert.match(script, /\}, \{ threshold: \[0\.5\] \}\)/);
  assert.match(script, /entry\.intersectionRatio < 0\.5/);
  assert.match(script, /\}, 1000\)/);
  assert.match(script, /\/api\/public\/ads\/\$\{Number\(node\.dataset\.adId\)\}\/impression/);
  assert.match(script, /session_token: advertisementSessionToken/);
  assert.match(script, /keepalive: true/);
});

test('recycled news cards retain their associated ad without adding it to feed news data', () => {
  const recycle = between('function recycleFeed', 'const RESTORE_AHEAD');
  assert.match(recycle, /entry\.adNode\?\.remove\(\)/);
  assert.match(recycle, /advertisement: entry\.advertisement/);
  const restore = between('function restoreRecycled', 'An IntersectionObserver only reports');
  assert.match(restore, /createAdvertisementNode\(advertisement\)/);
  assert.match(restore, /node\.after\(adNode\)/);
  assert.match(script, /function scheduleAdvertisementExpiry\(node, item\)/);
  assert.match(script, /Date\.parse\(advertisement\.ends_at\) > Date\.now\(\)/);
  assert.match(styles, /\.ad-card\{/);
  assert.match(styles, /\.ad-label\{/);
});
