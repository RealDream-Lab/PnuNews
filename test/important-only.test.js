import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const read = (relative) => readFileSync(`${root}${relative}`, 'utf8');
const version = JSON.parse(read('package.json')).version;

function walk(dir, out = []) {
  for (const name of readdirSync(`${root}${dir}`)) {
    const relative = `${dir}/${name}`;
    if (statSync(`${root}${relative}`).isDirectory()) walk(relative, out);
    else if (/\.(js|html|css|sql)$/.test(name)) out.push(relative);
  }
  return out;
}

test('there is no «urgent news» any more: nothing of it is left in the server, the pages, the styles or the later migrations (only the red colour keeps its old name)', () => {
  const files = [...walk('src'), ...walk('public'), ...walk('migrations')].filter((file) => !file.endsWith('001_core.sql') && !file.endsWith('2026120401_remove_urgent_flag.sql'));
  for (const file of files) {
    const text = read(file).replace(/var\(--urgent\)|--urgent:/g, '');
    assert.ok(!/is_urgent|urgent-label|is-urgent|data-urgent|flag-toggle\[data-flag="urgent"\]|\/urgent\b|\burgent:|'urgent'|"urgent"/.test(text), `${file} still knows the urgent flag`);
    assert.ok(!/خبر فوری/.test(text), `${file} still says «خبر فوری»`);
  }
});

test('the migration keeps the news that were urgent a moment ago visible as important, then drops the column', () => {
  const sql = read('migrations/2026120401_remove_urgent_flag.sql');
  assert.match(sql, /UPDATE news SET is_pinned = 1 WHERE is_urgent = 1 AND status = 'published' AND deleted_at IS NULL AND published_at > UTC_TIMESTAMP\(\) - INTERVAL 72 HOUR;/);
  assert.match(sql, /ALTER TABLE news DROP COLUMN IF EXISTS is_urgent;/);
  assert.ok(sql.indexOf('UPDATE news') < sql.indexOf('DROP COLUMN'), 'first the copy, then the drop');
});

test('the only mark is «important»: one route for it, one rule of 72 hours', () => {
  const admin = read('src/routes/news-admin.js');
  assert.match(admin, /const flag = 'pin';\s*router\.post\(`\/:id\/\$\{flag\}`/);
  assert.ok(!admin.includes('is_urgent'));
  assert.match(admin, /خبر مهم فقط تا \$\{FLAG_LIFETIME_HOURS\} ساعت پس از انتشار ممکن است/);
  const pub = read('src/routes/public.js');
  assert.match(pub, /if \(pinned\) filters\.push\('n\.is_pinned = 1'\);/);
});

test('an important news has a red title (card, strip and page); the strip card and the card say «خبر مهم»', () => {
  const css = read(`public/reader/styles.v${version}.css`);
  assert.match(css, /\.news-card\.is-important h2,\.pinned-card\.is-important h2,\.news-page h1\.is-important\{color:var\(--urgent\)\}/);
  assert.match(css, /\.news-card\.is-important::before\{background:var\(--urgent\)\}/);
  const app = read(`public/reader/app.v${version}.js`);
  assert.match(app, /const classes = \['news-card', item\.is_pinned \? 'is-important' : '',/);
  assert.match(app, /const classes = \['pinned-card', 'is-important',/);
  assert.match(app, /<h1\$\{item\.is_pinned \? ' class="is-important"' : ''\}>\$\{faEscape\(item\.title\)\}<\/h1>/);
  assert.ok(app.includes('<span class="card-kicker">خبر مهم</span>'));
});

test('the star on a card: for the people who may edit it, marks or unmarks at once without the dialog, only while the mark can change, and the page follows', () => {
  const editor = read(`public/shared/inline-edit.v${version}.js`);
  assert.match(editor, /star\.dataset\.importantNews = String\(id\);/);
  assert.match(editor, /star\.className = `\$\{editButton\.className\} card-important`;/, 'the place and the size of the pencil');
  assert.match(editor, /if \(!state \|\| state\.expired \|\| node\.dataset\.newsPageId \|\| !editButton\.isConnected \|\| node\.querySelector\('\[data-important-news\]'\)\) return;/, 'no star where the mark can no longer change, nor on the news page, nor twice');
  assert.match(editor, /await api\(`\/api\/admin\/news\/\$\{id\}\/pin`, \{ method: 'POST', body: JSON\.stringify\(\{ enabled: wanted \}\) \}\);/);
  assert.match(editor, /const star = event\.target\.closest\?\.\('\[data-important-news\]'\);\s*if \(star\) \{\s*event\.preventDefault\(\);\s*event\.stopPropagation\(\);\s*toggleImportant\(/, 'a click on the star never opens the news');
  assert.ok(!/toggleImportant[\s\S]{0,600}dialog\.showModal/.test(editor), 'no dialog');
  assert.match(editor, /onSaved\(\{ id \}\);/, 'the feed and the strip are refreshed after the change');
  assert.match(editor, /flags\.set\(Number\(id\), \{ pinned: Boolean\(state\.pinned\), expired: Boolean\(state\.expired\) \}\)/);
  const server = read('src/routes/news-admin.js');
  assert.match(server, /flags = Object\.fromEntries\(allowed\.map\(\(news\) => \[Number\(news\.id\), \{ pinned: Boolean\(news\.is_pinned\), expired: news\.status === 'published' && flagsHaveExpired\(news\.published_at, clock\(\)\) \}\]\)\);/);
  const css = read(`public/reader/styles.v${version}.css`);
  assert.match(css, /\.card-important\.is-on\{color:var\(--urgent\)\}\.card-important\.is-on \.icon\{fill:currentColor\}/);
  assert.match(css, /\.card-meta-overlay \.card-important\{left:6\.35rem\}/);
});
