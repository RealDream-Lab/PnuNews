import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const read = (relative) => readFileSync(`${root}${relative}`, 'utf8');
const version = JSON.parse(read('package.json')).version;

test('the time the top-cards hint spends on each card: a setting of the main admin, half a second to three in steps of a quarter, one second by default', () => {
  const admin = read('src/routes/admin.js');
  assert.match(admin, /'byline_show_person', 'site_title', 'strip_hint_seconds',/);
  assert.match(admin, /seconds < 0\.5 \|\| seconds > 3 \|\| Math\.round\(seconds \* 4\) !== seconds \* 4/);
  // the same check as the server, applied to what the page would get
  const valid = (value) => { const seconds = Number(value); return !(!Number.isFinite(seconds) || seconds < 0.5 || seconds > 3 || Math.round(seconds * 4) !== seconds * 4); };
  for (const good of ['0.5', '0.75', '1', '1.25', '2.5', '3', 1, 3]) assert.equal(valid(good), true, String(good));
  for (const bad of ['0.4', '0.6', '3.25', '0', '-1', 'abc', '', null, '1.1', NaN]) assert.equal(valid(bad), false, String(bad));
  const config = read('src/routes/public.js');
  assert.match(config, /hint >= 0\.5 && hint <= 3 && Math\.round\(hint \* 4\) === hint \* 4 \? hint : 1/, 'a missing or damaged value means one second');
  assert.match(config, /strip_hint_seconds: stripHintSeconds/);
});

test('the dashboard has the control for it (a slider with a live label), and saves and loads it', () => {
  const html = read('public/dashboard/index.html');
  assert.match(html, /name="strip_hint_seconds"\s+min="0\.5"\s+max="3"\s+step="0\.25"/);
  const js = read(`public/dashboard/dashboard.v${version}.js`);
  assert.match(js, /strip_hint_seconds: form\.elements\.strip_hint_seconds\.value,/);
  assert.match(js, /form\.elements\.strip_hint_seconds\.value = settings\.strip_hint_seconds \?\? "1";/);
  assert.match(js, /برای هر کارت/);
});
