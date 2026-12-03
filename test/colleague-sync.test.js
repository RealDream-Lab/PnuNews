import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const version = JSON.parse(readFileSync(`${root}package.json`, 'utf8')).version;
const app = readFileSync(`${root}public/reader/app.v${version}.js`, 'utf8');

// the function that turns the three switches off, run with a fake device
function device() {
  const storage = new Map();
  const prefs = { country: true, province: true, siblings: true, radio: true };
  const localStorage = { getItem: (key) => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, String(value)) };
  const source = app.slice(app.indexOf("const COLLEAGUE_DEFAULTS_KEY"), app.indexOf('// Called whenever the signed-in reader becomes known or changes.'));
  const apply = new Function('prefs', 'PREFS_KEY', 'localStorage', `${source}\nreturn applyColleagueDefaults;`)(prefs, 'prefs-key', localStorage);
  return { apply, prefs, storage };
}

test('the three switches are turned off when a colleague is first known on a device, for each colleague once, and never against their own choice', () => {
  const { apply, prefs, storage } = device();
  assert.equal(apply({ id: 5 }), true);
  assert.deepEqual([prefs.country, prefs.province, prefs.siblings, prefs.radio], [false, false, false, true], 'only the three, nothing else');
  assert.ok(storage.get('prefs-key').includes('"country":false'));
  prefs.country = true; // the reader turns one on
  assert.equal(apply({ id: 5 }), false);
  assert.equal(prefs.country, true, 'their choice stays');
  assert.equal(apply({ id: 6 }), true, 'another colleague on the same device (or the same one after an approval) starts the same way');
  assert.deepEqual([prefs.country, prefs.province, prefs.siblings], [false, false, false]);
  assert.equal(apply({ id: 6 }), false);
});

test('a reader who was a colleague asks for the private feed from the first request, and the answer of the server corrects the guess', () => {
  assert.match(app, /let colleagueViewer = \(\(\) => \{ try \{ return localStorage\.getItem\(WAS_COLLEAGUE_KEY\) === '1'; \} catch \{ return false; \} \}\)\(\);/);
  assert.ok(app.indexOf("const WAS_COLLEAGUE_KEY = 'pnu.was-colleague';") < app.indexOf('let colleagueViewer'), 'the key is defined before it is used');
  assert.match(app, /if \(colleagueViewer\) \{ try \{ localStorage\.setItem\(WAS_COLLEAGUE_KEY, '1'\); \} catch \{\} \} else forgetInternalBookmarks\(\);/);
});

test('the page asks again about the membership when it comes back to the foreground and every minute and a half, so a change shows without a refresh', () => {
  assert.match(app, /async function recheckAccount\(\) \{\s*if \(!readerUser \|\| document\.hidden\) return;/, 'only for a known reader and a visible page');
  assert.match(app, /setInterval\(recheckAccount, 90_000\);/);
  assert.match(app, /document\.addEventListener\('visibilitychange', \(\) => \{ if \(!document\.hidden && Date\.now\(\) - lastAccountCheck > 15_000\) recheckAccount\(\); \}\);/);
  assert.match(app, /readerUser = user \?\? null;\s*syncColleague\(readerUser\);\s*syncAccountUi\(\);/, 'what changed is applied: the feed is reloaded when the membership changed');
});
