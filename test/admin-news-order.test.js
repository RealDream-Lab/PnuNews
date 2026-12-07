import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');

test('dashboard lists are ordered by the printed publication date, not by the last edit', () => {
  const list = read('../src/routes/news-admin.js');
  assert.match(list, /SORT_AT_SQL = 'COALESCE\(n\.published_at, n\.updated_at\)'/);
  assert.match(list, /ORDER BY \$\{SORT_AT_SQL\} DESC, n\.id DESC/);
  assert.ok(!/ORDER BY n\.updated_at/.test(list));
  // the page cursor walks the same key, or the next page would repeat or skip rows
  assert.match(list, /\$\{SORT_AT_SQL\} < \? OR \(\$\{SORT_AT_SQL\} = \? AND n\.id < \?\)/);
  assert.match(list, /JSON\.stringify\(\{ sortAt: at\.toISOString\(\)/);
  const overview = read('../src/routes/admin.js');
  assert.match(overview, /ORDER BY COALESCE\(n\.published_at, n\.updated_at\) DESC, n\.id DESC LIMIT 10/);
});
