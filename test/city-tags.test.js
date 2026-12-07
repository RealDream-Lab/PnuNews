import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { syncCityTags } from '../src/lib/city-tags.js';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');

test('saving a news rebuilds its city tags inside the same transaction connection', async () => {
  const statements = [];
  const connection = { execute: async (sql, params) => { statements.push({ sql: sql.replace(/\s+/g, ' ').trim(), params }); return [{}]; } };
  await syncCityTags(connection, 42);
  assert.equal(statements.length, 2);
  assert.deepEqual(statements[0], { sql: 'DELETE FROM news_city_tags WHERE news_id = ?', params: [42] });
  assert.match(statements[1].sql, /^INSERT INTO news_city_tags \(news_id, region_id\) SELECT CAST\(\? AS UNSIGNED\), city\.id FROM regions city WHERE city\.type = 'city'/);
  assert.match(statements[1].sql, /news_targets target WHERE target\.news_id = \?/, 'the cities among the targets');
  assert.match(statements[1].sql, /origin\.origin_region_id FROM news origin WHERE origin\.id = \?/, 'and the city that published the news');
  assert.deepEqual(statements[1].params, [42, 42, 42]);
});

test('every way of saving a news in the dashboard API rebuilds the tags', () => {
  const source = read('../src/routes/news-admin.js');
  assert.match(source, /import \{ syncCityTags \} from '\.\.\/lib\/city-tags\.js'/);
  // create, edit (also when no target list is sent: re-saving an old news is what tags it) and hand-over to another author
  assert.equal(source.match(/await syncCityTags\(connection, /g).length, 3);
  const edit = source.slice(source.indexOf("router.put('/:id'"), source.indexOf("router.delete('/:id'"));
  assert.ok(edit.indexOf('syncCityTags') > edit.indexOf('updateNewsTargets'), 'after the targets are written');
  assert.ok(!/if \(targets\) await syncCityTags/.test(edit), 'not only when the targets changed');
});

test('the migration creates the tag table with cascading keys', () => {
  const sql = read('../migrations/2026120701_news_city_tags.sql');
  assert.match(sql, /CREATE TABLE IF NOT EXISTS news_city_tags/);
  assert.match(sql, /PRIMARY KEY \(news_id, region_id\)/);
  assert.match(sql, /FOREIGN KEY \(news_id\) REFERENCES news\(id\) ON DELETE CASCADE/);
  assert.match(sql, /FOREIGN KEY \(region_id\) REFERENCES regions\(id\) ON DELETE CASCADE/);
});

test('public API: only cities of the reader\'s own province are offered, and the feed can be filtered by one', () => {
  const source = read('../src/routes/public.js');
  const offered = source.slice(source.indexOf('async function visibleCityTagCounts'), source.indexOf('async function feedRows'));
  assert.match(offered, /tag_city\.parent_id = \?/);
  assert.match(offered, /\[Number\(city\.province_id\), \.\.\.values\]/);
  assert.match(offered, /visibility_override <> 'hide'/);
  assert.match(source, /return \{ categories, cities \}/);
  assert.match(source, /request\.query\.tag_city/);
  assert.match(source, /FROM news_city_tags city_tag WHERE city_tag\.news_id = n\.id AND city_tag\.region_id = \?/);
  // a filtered first page must never be answered from the cache entry of another filter
  assert.match(source, /`feed:\$\{cityId\}:\$\{scope\}:\$\{categoryId \?\? 0\}:\$\{cityTagId \?\? 0\}:/);
});

test('reader: the tag dialog lists the cities, the choice is kept on the device and sent with every feed request', () => {
  const html = read('../public/index.html');
  assert.match(html, /id="city-tag-list"/);
  assert.match(html, /id="city-tag-group" hidden/);
  const { version } = JSON.parse(read('../package.json'));
  const app = read(`../public/reader/app.v${version}.js`);
  assert.match(app, /tag_city: String\(state\.cityTag\)/);
  assert.match(app, /CITY_TAG_KEY = 'pnu\.cityTag'/);
  assert.match(app, /state\.cityTags = Array\.isArray\(data\.cities\)/);
  assert.match(app, /data-city-tag-id/);
  // the live check and the new-news banner must notice a changed city tag, like a changed category
  assert.ok((app.match(/state\.cityTag !== cityTagId|state\.cityTag === cityTagId/g) ?? []).length >= 2);
  // another province means another list of cities: the old choice is dropped
  assert.match(app, /Number\(state\.province\.id\) !== Number\(province\.id\)/);
});
