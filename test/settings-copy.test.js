import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const version = JSON.parse(readFileSync(`${root}package.json`, 'utf8')).version;
const html = readFileSync(`${root}public/index.html`, 'utf8');
const app = readFileSync(`${root}public/reader/app.v${version}.js`, 'utf8');
const start = html.indexOf('<dialog id="settings-dialog"');
const settings = html.slice(start, html.indexOf('</dialog>', start));
const row = (key) => [...settings.matchAll(/<label\b[^>]*>([\s\S]*?)<\/label>/g)].find((match) => match[1].includes(`data-pref="${key}"`))?.[1] ?? '';

test('reader settings omit redundant descriptions and retain only useful context', () => {
  for (const key of ['radio', 'autoplay', 'prayer', 'country', 'province', 'siblings']) {
    assert.ok(row(key), `the ${key} preference still has its label and switch`);
  }
  for (const key of ['radio', 'country', 'siblings']) assert.ok(!row(key).includes('<small'), `${key} has no repetitive description`);
  assert.match(row('autoplay'), /ممکن است پخش خودکار به اولین لمس صفحه نیاز داشته باشد/);
  assert.match(row('prayer'), /اجازهٔ موقعیت مکانی لازم است/);
  assert.match(row('province'), /خبرهایی که برای کل استان منتشر شده است/);
  assert.match(settings, /id="push-hint"[^>]*>خبرهای تازهٔ دانشگاه را حتی وقتی سایت بسته است روی همین دستگاه ببینید/);
  assert.match(settings, /انتخاب شما فقط روی همین دستگاه ذخیره می‌شود/);
  assert.match(settings, /خبرهای مرکز دانشگاهی خودتان همیشه نمایش داده می‌شود/);
  assert.ok(!html.includes('pref-siblings-hint'));
  assert.ok(!app.includes('pref-siblings-hint'), 'removed dynamic description is no longer written by the app');
});
