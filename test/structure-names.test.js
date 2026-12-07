import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const read = (relative) => readFileSync(`${root}${relative}`, 'utf8');
const version = JSON.parse(read('package.json')).version;

const visibleLines = (text, html = false) => {
  let inComment = false;
  return text.split('\n').filter((line) => {
    const trimmed = line.trim();
    if (html) {
      if (trimmed.includes('<!--') && !trimmed.includes('-->')) inComment = true;
      if (inComment) { if (trimmed.includes('-->')) inComment = false; return false; }
      return !trimmed.startsWith('<!--');
    }
    return !(trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*'));
  });
};

test('in the panel the two levels are «ستاد» (what was the province) and «مجموعه» (what was the university center); the central organisation keeps its name', () => {
  for (const [file, html] of [['public/dashboard/index.html', true], [`public/dashboard/dashboard.v${version}.js`, false]]) {
    for (const line of visibleLines(read(file), html)) {
      assert.ok(!/استان|مراکز|مرکز دانشگاهی|مرکز(?!ی)/.test(line), `${file}: ${line.trim().slice(0, 100)}`);
    }
  }
  const html = read('public/dashboard/index.html');
  assert.match(html, /<option value="province">ستاد<\/option>/);
  assert.match(html, /<option value="city" selected>مجموعه<\/option>/);
  assert.match(html, /＋ افزودن ستاد یا مجموعه/);
  assert.match(html, /سازمان مرکزی، ستاد یا مجموعه/, '«سازمان مرکزی» is not renamed');
  const js = read(`public/dashboard/dashboard.v${version}.js`);
  assert.match(js, /province_admin: "مدیر ستاد",/);
  assert.match(js, /city_admin: "مدیر مجموعه",/);
  assert.match(js, /country_admin: "روابط عمومی سازمان مرکزی",/);
});

test('the readers\' page still says what it said (the rename is for the panel only)', () => {
  const reader = read(`public/reader/app.v${version}.js`);
  assert.ok(!reader.includes('ستاد'), 'no «ستاد» on the readers\' pages');
  assert.ok(/استان/.test(reader));
});
