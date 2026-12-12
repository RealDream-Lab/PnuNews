import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const version = JSON.parse(readFileSync(`${root}package.json`, 'utf8')).version;
const html = readFileSync(`${root}public/index.html`, 'utf8');
const app = readFileSync(`${root}public/reader/app.v${version}.js`, 'utf8');
const css = readFileSync(`${root}public/reader/styles.v${version}.css`, 'utf8');
const start = html.indexOf('<dialog id="settings-dialog"');
const settings = html.slice(start, html.indexOf('</dialog>', start));
const row = (key) => [...settings.matchAll(/<label\b[^>]*>([\s\S]*?)<\/label>/g)].find((match) => match[1].includes(`data-pref="${key}"`))?.[1] ?? '';

test('settings are a bottom sheet on phones and return to a centered dialog on larger screens', () => {
  assert.match(css, /@media\(max-width:767px\)\{\s*#settings-dialog\{inset:auto 0 0;width:100%;[^}]*margin:0\}\s*#settings-dialog \.info-panel\{[^}]*border-radius:22px 22px 0 0/);
  assert.match(css, /\.info-dialog\{position:fixed;inset:0;margin:auto/);
});

test('reader settings show concise switch labels without static descriptions', () => {
  for (const asset of [`/reader/styles.v${version}.css`, `/shared/theme.v${version}.js`, `/reader/app.v${version}.js`]) {
    assert.ok(html.includes(asset), `the page loads the current versioned asset ${asset}`);
  }
  for (const key of ['radio', 'autoplay', 'prayer', 'country', 'province', 'siblings']) {
    assert.ok(row(key), `the ${key} preference still has its label and switch`);
    assert.ok(!row(key).includes('<small'), `${key} has no description beneath its switch label`);
  }
  assert.match(settings, /id="push-hint" hidden><\/small>/, 'push status text starts hidden and appears only for a current status or error');
  assert.match(app, /const PUSH_HINT = '';/, 'there is no static default push description');
  assert.match(app, /pushHint\.hidden = !text;/, 'empty push status stays hidden');
  assert.ok(!settings.includes('info-sub') && !settings.includes('info-note'), 'the settings dialog has no extra explanatory lines');
  assert.ok(!html.includes('pref-siblings-hint'));
  assert.ok(!app.includes('pref-siblings-hint'), 'removed dynamic description is no longer written by the app');
});
