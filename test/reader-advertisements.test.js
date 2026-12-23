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

test('advertisements are requested for the selected city independently of news filters and are not suppressed after an impression', () => {
  const request = between('async function ensureAdvertisementsForCity', 'function takeWeightedAdvertisement');
  assert.match(request, /\/api\/public\/ads\?\$\{params\}/);
  assert.match(request, /new URLSearchParams\(\{ city: String\(id\) \}\)/);
  assert.doesNotMatch(request, /category|cityTag|searchTokens|advertisementSeenIds|AD_SEEN_IDS_KEY/);
  assert.match(script, /const AD_WEIGHT_STATE_KEY = 'pnu\.ad-weight-state'/);
  assert.match(script, /sessionStorage\.setItem\(AD_WEIGHT_STATE_KEY/);
  assert.doesNotMatch(script, /AD_SEEN_IDS_KEY|advertisementSeenIds/);
});

test('the first advertisement is always the second feed card; later insertions remain spaced 4–7 news cards apart', () => {
  assert.match(script, /function randomAdInterval\(\) \{ return 4 \+ Math\.floor\(Math\.random\(\) \* 4\); \}/);
  const insert = between('function insertAdvertisementAfter', 'function findCity');
  assert.match(insert, /const isFirstCard = state\.entries\.length === 0/);
  assert.match(insert, /if \(!isFirstCard && state\.organicCardsSinceAd < state\.nextAdAfter\) return null/);
  assert.match(insert, /takeWeightedAdvertisement\(state\.advertisements\)/);
  assert.match(insert, /newsNode\.after\(node\)/);
  assert.doesNotMatch(insert, /hasFollowingNews|rememberAdvertisement/);
  const loadMore = between('async function loadMore()', 'function cardMatchesSearch');
  assert.match(loadMore, /if \(data\.items\.length && \(!state\.cursor \|\| state\.organicCardsSinceAd \+ data\.items\.length >= state\.nextAdAfter\)\) await adsRequest/);
  const search = between('function applySearchFilter', 'Cards recycled off the top');
  assert.match(search, /article\.news-card/);
  assert.doesNotMatch(search, /ad-card/);
  assert.match(script, /const entry = \{ id: item\.id, node, item, sig: itemSignature\(item\), advertisement: null, adNode: null \}/);
});

test('smooth weighted rotation shows every eligible advertisement in the configured weight ratio', () => {
  const source = between('function takeWeightedAdvertisement', 'function advertisementMarkup');
  const storage = new Map();
  const context = {
    AD_WEIGHT_STATE_KEY: 'weights',
    advertisementWeightState: new Map(),
    sessionStorage: { setItem: (key, value) => storage.set(key, value) },
  };
  const choose = runInNewContext(`${source}; takeWeightedAdvertisement`, context);
  const counts = new Map();
  const items = [
    { id: 10, weight: 3, ends_at: '2100-01-01T00:00:00.000Z' },
    { id: 20, weight: 1, ends_at: '2100-01-01T00:00:00.000Z' },
  ];
  for (let index = 0; index < 100; index += 1) {
    const selected = choose(items);
    counts.set(selected.id, (counts.get(selected.id) ?? 0) + 1);
  }
  assert.deepEqual([...counts.entries()], [[10, 75], [20, 25]]);
  assert.ok(storage.has('weights'));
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
  assert.match(styles, /\.card-cover-frame \.card-views\{position:absolute;inset-block-start:\.5rem;inset-inline-start:\.5rem/);
});
