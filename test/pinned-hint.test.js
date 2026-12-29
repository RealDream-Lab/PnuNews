import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const version = JSON.parse(readFileSync(`${root}package.json`, 'utf8')).version;
const app = readFileSync(`${root}public/reader/app.v${version}.js`, 'utf8');
const hint = app.slice(app.indexOf('// It goes all the way to the end'), app.indexOf('pinnedStrip.addEventListener("click", (event) => {'));

test('the top cards give one gentle hint when more of them are hidden: out, a short hold, back', () => {
  assert.ok(hint.length > 500, 'the hint code exists');
  assert.match(hint, /PINNED_HINT_HOLD_MS = 350;\s*const PINNED_HINT_MIN_LEG_MS = 500;/);
  assert.match(hint, /return Number\.isFinite\(seconds\) && seconds >= 0\.5 && seconds <= 3\s+\? seconds\s+:\s+1;/, 'one second a card unless a valid setting says otherwise');
  assert.match(hint, /const pinnedHintLeg = \(distance\) => \{[\s\S]*\(distance \/ Math\.max\(1, cardWidth\)\) \* pinnedHintSeconds\(\) \* 1000/, 'each card takes the same time');
  assert.match(hint, /let pinnedHintDone = false;/);
  assert.match(hint, /function playPinnedHint\(onComplete\) \{\s*pinnedHintDone = true;/, 'it can only ever play once per page open');
  assert.match(hint, /function playStripHint\(strip, distance, direction, leg, onComplete = \(\) => \{\}\)/);
  assert.match(hint, /strip\.scrollLeft = expected \* direction;/, 'it follows the strip\'s own direction (negative in right-to-left)');
  assert.match(hint, /if \(elapsed >= total\) \{\s*stop\(true\);\s*return;/);
  assert.match(hint, /expected = elapsed >= total \? 0 : offsetAt\(elapsed\)/, 'it ends exactly where it started');
  assert.match(hint, /const distance = max;/, 'the whole way, to the end of the last card');
  assert.match(hint, /const total = leg \+ PINNED_HINT_HOLD_MS \+ leg;/);
});

test('it runs only when it makes sense: something is hidden, the reader has not moved it, the page is ready and the strip is on screen', () => {
  assert.match(hint, /reducedMotion\.matches \|\|\s*document\.hidden \|\|\s*section\.hidden/);
  assert.match(hint, /\(startupLoaderEl && !startupLoaderEl\.hidden\)[\s\S]*document\.querySelector\(["']\.news-page["']\)/, 'not under the visible loading layer, not on an article');
  assert.match(hint, /document\.querySelector\(["']dialog\[open\]["']\)/);
  assert.match(hint, /return max >= 24 && position <= 2;/, 'all cards overflow and the reader has not moved the strip');
  assert.match(hint, /box\.bottom > 0 && box\.top < innerHeight/);
  const schedule = hint.slice(hint.indexOf('function schedulePinnedHint'), hint.indexOf('new MutationObserver(schedulePinnedHint)'));
  assert.match(schedule, /if \(pinnedHintReady\(\)\)[\s\S]*playPinnedHint/);
  assert.match(schedule, /else if \(pinnedHintSettledReady\(\)\)[\s\S]*startTodayEventsHint/);
  assert.match(schedule, /else if \(!pinnedHintDone && startupLoaderEl && !startupLoaderEl\.hidden\)\s+schedulePinnedHint\(\)/, 'it retries only while the startup loader is still visible');
  assert.match(schedule, /\}, 1200\)/);
  assert.match(hint, /new MutationObserver\(schedulePinnedHint\)\.observe\(pinnedStrip/);
});

test('the reader always wins: a touch, wheel, key or any outside movement stops it at once and leaves the strip where they put it', () => {
  for (const type of ['pointerdown', 'touchstart', 'wheel', 'keydown']) assert.ok(hint.includes(`"${type}"`), type);
  assert.match(hint, /strip\.addEventListener\(type, onInteraction, \{ passive: true \}\)/);
  assert.match(hint, /strip\.removeEventListener\(type, onInteraction\)/);
  assert.match(hint, /Math\.abs\(Math\.abs\(strip\.scrollLeft\) - expected\) > 3\)\s*\{\s*stop\(\);\s*return;/);
  assert.match(hint, /if \(completed\) onComplete\(\);/, 'interrupting the upper strip does not start the next hint');
  assert.ok(!/scrollTo|scrollBy|behavior:/.test(hint), 'it does not use the browser\'s smooth scrolling (its speed cannot be controlled and it cannot be cancelled cleanly)');
});

test('the events strip starts only after the upper strip completes and uses the same out-and-back timing', () => {
  assert.match(hint, /playPinnedHint\(\(\) => \{\s*pinnedHintFinished = true;\s*startTodayEventsHint\(\);/);
  assert.match(hint, /pinnedHintDone = true;\s*pinnedHintFinished = true;\s*startTodayEventsHint\(\);/, 'when the upper strip fits, the events strip is next');
  assert.match(hint, /!pinnedHintFinished \|\|\s*!prefs\.events \|\|\s*todayEvents\.hidden/);
  assert.match(hint, /function todayEventsHintLeg\(distance\)[\s\S]*pinnedHintSeconds\(\) \* 1000/);
  assert.match(hint, /playStripHint\(\s*todayEventsList,\s*max,\s*direction,\s*todayEventsHintLeg\(max\)/);
  assert.match(hint, /new MutationObserver\(startTodayEventsHint\)\.observe\(todayEventsList/);
});
