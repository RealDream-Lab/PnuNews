import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const version = JSON.parse(readFileSync(`${root}package.json`, 'utf8')).version;
const script = readFileSync(`${root}public/reader/app.v${version}.js`, 'utf8');
const styles = readFileSync(`${root}public/reader/styles.v${version}.css`, 'utf8');
const shell = readFileSync(`${root}public/index.html`, 'utf8');
const theme = readFileSync(`${root}public/shared/theme.v${version}.js`, 'utf8');
const between = (start, end) => script.slice(script.indexOf(start), script.indexOf(end, script.indexOf(start)));

test('reader defaults to light theme and enables sibling-center news while preserving saved choices', () => {
  assert.match(script, /DEFAULT_PREFS = Object\.freeze\(\{ radio: true, autoplay: false, country: true, province: true, siblings: true, prayer: false \}\)/);
  const colleagueDefaults = between('function applyColleagueDefaults(user)', '// Called whenever the signed-in reader becomes known');
  assert.match(colleagueDefaults, /prefs\.country = false;[\s\S]*prefs\.province = false;/);
  assert.doesNotMatch(colleagueDefaults, /prefs\.siblings = false/);
  assert.match(shell, /<html lang="fa" dir="rtl" data-theme="light">/);
  assert.match(shell, /href="\/manifest\.webmanifest" id="app-manifest"/);
  assert.match(theme, /root\.dataset\.theme = stored\(\) \?\? root\.dataset\.theme \?\? 'dark';/);
});

test('advertisements are requested independently of news filters and each campaign is tracked once per page load', () => {
  const request = between('async function ensureAdvertisementsForCity', 'function takeNextAdvertisement');
  assert.match(request, /\/api\/public\/ads\?\$\{params\}/);
  assert.match(request, /new URLSearchParams\(\{ city: String\(id\) \}\)/);
  assert.match(request, /weightedAdvertisementOrder\(items\.filter\(\(item\) => !advertisementShownIds\.has\(Number\(item\.id\)\)\)\)/);
  assert.doesNotMatch(request, /category|cityTag|searchTokens/);
  assert.match(script, /const advertisementShownIds = new Set\(\)/);
  assert.doesNotMatch(script, /AD_WEIGHT_STATE_KEY|advertisementWeightState/);
});

test('the first advertisement is the second feed card; later unique ads are spaced 5–7 news cards apart', () => {
  assert.match(script, /function randomAdInterval\(\) \{ return 5 \+ Math\.floor\(Math\.random\(\) \* 3\); \}/);
  const insert = between('function insertAdvertisementAfter', 'function findCity');
  assert.match(insert, /const isFirstCard = state\.entries\.length === 0/);
  assert.match(insert, /if \(!isFirstCard && state\.organicCardsSinceAd < state\.nextAdAfter\) return null/);
  assert.match(insert, /takeNextAdvertisement\(state\.advertisements\)/);
  assert.match(insert, /newsNode\.after\(node\)/);
  assert.doesNotMatch(insert, /hasFollowingNews|takeWeightedAdvertisement/);
  const take = between('function takeNextAdvertisement', 'function advertisementMarkup');
  assert.match(take, /items\.shift\(\)/);
  assert.match(take, /advertisementShownIds\.add\(Number\(item\.id\)\)/);
  const loadMore = between('async function loadMore()', 'function cardMatchesSearch');
  assert.match(loadMore, /if \(data\.items\.length && \(!state\.cursor \|\| state\.organicCardsSinceAd \+ data\.items\.length >= state\.nextAdAfter\)\) await adsRequest/);
  const search = between('function applySearchFilter', 'Cards recycled off the top');
  assert.match(search, /article\.news-card/);
  assert.doesNotMatch(search, /ad-card/);
  assert.match(script, /const entry = \{ id: item\.id, node, item, sig: itemSignature\(item\), advertisement: null, adNode: null \}/);
});

test('weighted order includes each active campaign once and weights which one leads', () => {
  const source = between('function weightedAdvertisementOrder', 'async function ensureAdvertisementsForCity');
  const items = [{ id: 10, weight: 3 }, { id: 20, weight: 1 }];
  const orderWith = (randomValue) => {
    const math = Object.create(Math);
    math.random = () => randomValue;
    const order = runInNewContext(`${source}; weightedAdvertisementOrder`, { Math: math })(items);
    return Array.from(order, (item) => item.id);
  };
  const highWeightFirst = orderWith(0.5);
  const lowWeightFirst = orderWith(0.8);
  assert.deepEqual(highWeightFirst, [10, 20]);
  assert.deepEqual(lowWeightFirst, [20, 10]);
  assert.equal(new Set(highWeightFirst).size, items.length);
  assert.equal(new Set(lowWeightFirst).size, items.length);
});

test('ad cards show editable public labels in the optional cover strip, keep title above summary, and place stats with cover views', () => {
  const markup = between('function advertisementMarkup', 'function createAdvertisementNode');
  assert.match(markup, /const publicLabel = String\(item\.public_label \?\? ''\)\.trim\(\)/);
  assert.match(markup, /const overlay = publicLabel[\s\S]*?card-meta-overlay/);
  assert.match(markup, /const cardMeta = !cover && badge \?/);
  assert.match(markup, /const badge = publicLabel \? `<span class="card-kicker ad-label">\$\{faEscape\(publicLabel\)\}<\/span>` : ''/);
  assert.match(markup, /const heading = title \? `<h2>\$\{faEscape\(title\)\}<\/h2>` : ''/);
  assert.match(markup, /card-content">\$\{cardMeta\}\$\{heading\}\$\{summary\}/);
  assert.match(markup, /const stats = `<span class="card-views ad-card-views"/);
  assert.match(markup, /card-cover-frame[\s\S]*?\$\{stats\}\$\{overlay\}/);
  assert.match(markup, /const footerStats = cover \? '' : `<div class="card-foot ad-card-foot">\$\{stats\}<\/div>`/);
  assert.match(markup, /#icon-eye/);
  assert.match(markup, /#icon-click/);
  assert.match(shell, /<symbol id="icon-click"/);
  assert.match(markup, /new URL\(item\.target_url, location\.href\)\.origin !== location\.origin/);
  assert.match(markup, /target="_blank" rel="noopener noreferrer"/);
  assert.match(markup, /href="\$\{escapeHtml\(item\.click_url\)\}"/);
  assert.doesNotMatch(markup, /advertiser_name/);
});

test('impressions require at least 50% visibility for one second and are deduplicated by session token', () => {
  assert.match(script, /\}, \{ threshold: \[0\.5\] \}\)/);
  assert.match(script, /entry\.intersectionRatio < 0\.5/);
  assert.match(script, /\}, 1000\)/);
  assert.match(script, /\/api\/public\/ads\/\$\{adId\}\/impression/);
  assert.match(script, /session_token: advertisementSessionToken/);
  assert.match(script, /readAdvertisementSessionCookie/);
  assert.match(script, /SameSite=Lax/);
  assert.match(script, /advertisementImpressionsSent\.has\(adId\)/);
  assert.match(script, /keepalive: true/);
});

test('advertisement session cookie stays stable across page loads when sessionStorage is blocked', () => {
  let cookie = '';
  const readToken = () => runInNewContext(`${between('const AD_SESSION_TOKEN_KEY', 'function randomAdInterval()')}; advertisementSessionToken`, {
    sessionStorage: { getItem() { throw new Error('blocked'); }, setItem() { throw new Error('blocked'); } },
    document: { get cookie() { return cookie; }, set cookie(value) { cookie = value.split(';')[0]; } },
    location: { protocol: 'https:' },
    crypto: { getRandomValues(bytes) { bytes.fill(7); return bytes; } },
  });
  const first = readToken();
  const second = readToken();
  assert.match(first, /^[a-f0-9]{32}$/);
  assert.equal(second, first);
});

test('advertisement session cookie takes precedence over per-tab storage', () => {
  let cookie = 'pnu.ad-session-token=1234567890abcdef1234567890abcdef';
  const token = runInNewContext(`${between('const AD_SESSION_TOKEN_KEY', 'function randomAdInterval()')}; advertisementSessionToken`, {
    sessionStorage: { getItem() { return 'fedcba0987654321fedcba0987654321'; }, setItem() {} },
    document: { get cookie() { return cookie; }, set cookie(value) { cookie = value.split(';')[0]; } },
    location: { protocol: 'https:' },
  });
  assert.equal(token, '1234567890abcdef1234567890abcdef');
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
  assert.match(styles, /\.ad-card\{[^}]*border:1px solid var\(--border\)/);
  assert.match(styles, /\.ad-label\{/);
  assert.match(styles, /\.news-card,\.pinned-card,\.account-card,\.ad-card\{transition:transform \.15s ease,box-shadow \.15s ease,border-color \.12s ease\}/);
  assert.match(styles, /\.news-card:hover,\.pinned-card:hover,\.account-card:hover,\.ad-card:hover\{z-index:1;transform:translateY\(-4px\);box-shadow:var\(--lift-shadow\)\}/);
  assert.match(styles, /@media\(hover:hover\)\{\.ad-card:hover\{border-color:var\(--amber\)\}\}/);
  assert.match(styles, /\.card-cover-frame \.card-views\{position:absolute;inset-block-start:\.5rem;inset-inline-start:\.5rem/);
});
