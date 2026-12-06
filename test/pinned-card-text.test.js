import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const version = JSON.parse(readFileSync(`${root}package.json`, 'utf8')).version;
const styles = readFileSync(`${root}public/reader/styles.v${version}.css`, 'utf8');

test('the small important cards use a smaller title that shows up to three lines', () => {
  assert.match(styles, /\.pinned-card h2\{font-size:\.82rem;line-height:1\.5;margin:0;display:-webkit-box;-webkit-line-clamp:3;line-clamp:3;/);
  assert.match(styles, /\.pinned-card \.card-kicker\{font-size:\.7rem;line-height:1\.5\}/);
});

test('the title scales with the reader\'s A+/A− buttons (rem, not px) and the ordinary cards are untouched', () => {
  const rule = styles.split('\n').find((line) => line.startsWith('.pinned-card h2{'));
  assert.doesNotMatch(rule, /px/);
  assert.doesNotMatch(styles, /\.news-card h2\{[^}]*\.82rem/);
});

test('the important card in the strip has the same frame as the others (only its label and its text are red)', () => {
  const version = JSON.parse(readFileSync(`${root}package.json`, 'utf8')).version;
  const styles = readFileSync(`${root}public/reader/styles.v${version}.css`, 'utf8');
  assert.ok(!/\.pinned-card\.is-important\{[^}]*border/.test(styles), 'no red frame');
  assert.match(styles, /\.pinned-card\.is-important \.card-kicker\{color:var\(--urgent\)/);
  assert.match(styles, /\.pinned-card\{[^}]*border:1px solid var\(--border\)/);
});

test('the important cards show the summary instead of the title, fall back to the title, and keep the title as the accessible name', () => {
  const app = readFileSync(`${root}public/reader/app.v${version}.js`, 'utf8');
  assert.match(app, /<h2>\$\{faEscape\(pinnedText\(item\)\)\}<\/h2><\/div><\/article>`;/);
  assert.match(app, /return summary \|\| item\.title;/);
  const markup = app.slice(app.indexOf('function pinnedMarkup'), app.indexOf('const PORTAL_LABEL'));
  assert.match(markup, /aria-label="\$\{faEscape\(item\.title\)\}"/, 'the link is still named by the title');
  assert.match(markup, /data-search-summary="\$\{escapeHtml\(item\.summary \?\? ''\)\}"/, 'search still sees the summary');
  assert.ok(!/<h2>\$\{(?:escapeHtml|faEscape)\(item\.title\)\}<\/h2>/.test(markup), 'the title is no longer the card text');
});
