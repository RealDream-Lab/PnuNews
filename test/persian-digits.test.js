import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const version = JSON.parse(readFileSync(`${root}package.json`, 'utf8')).version;
const app = readFileSync(`${root}public/reader/app.v${version}.js`, 'utf8');

const faText = new Function(`${app.slice(app.indexOf("const FA_DIGITS"), app.indexOf("const faEscape"))}\nreturn faText;`)();

test('digits written by editors become Persian digits; nothing else is touched', () => {
  assert.equal(faText('جلسهٔ 12 آذر 1405 ساعت 14:30'), 'جلسهٔ ۱۲ آذر ۱۴۰۵ ساعت ۱۴:۳۰');
  assert.equal(faText('COVID-19'), 'COVID-۱۹');
  assert.equal(faText('۱۲۳ و ١٢٣'), '۱۲۳ و ١٢٣', 'already Persian or Arabic digits stay as they are');
  assert.equal(faText(null), '');
  assert.equal(faText(undefined), '');
  assert.equal(faText(405), '۴۰۵');
});

test('the cards and the news page draw titles, summaries, units and categories through it', () => {
  for (const field of ['item.title', 'item.summary', 'item.publisher_unit', 'item.publisher_name']) assert.ok(app.includes(`faEscape(${field})`), field);
  assert.ok(!/<h2>\$\{escapeHtml\(item\.title\)\}<\/h2>/.test(app), 'no card title drawn without it');
  assert.ok(!/<h1>\$\{escapeHtml\(item\.title\)\}<\/h1>/.test(app), 'nor the page title');
  assert.match(app, /document\.title = `\$\{faText\(item\.title\)\} — /);
});

test('the body: text nodes only, never code, preformatted text, scripts, or the text of an address-like link', () => {
  const block = app.slice(app.indexOf('function newTabLinks'), app.indexOf('function pageSaveMarkup'));
  assert.match(block, /createTreeWalker\(template\.content, NodeFilter\.SHOW_TEXT\)/);
  assert.match(block, /closest\('code, pre, script, style'\)\) continue;/);
  assert.match(block, /closest\('a'\) && \/\^\(https\?:\|www\\\.\|\\S\+@\\S\+\)\/i\.test\(node\.nodeValue\.trim\(\)\)\) continue;/);
  assert.match(block, /node\.nodeValue = faText\(node\.nodeValue\);/);
  assert.ok(block.indexOf('faText(node.nodeValue)') < block.indexOf("link.setAttribute('target'"), 'the text is converted, the attributes (addresses) are not');
});
