import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createStaticAssets } from '../src/lib/static.js';

const publicRoot = new URL('../public', import.meta.url).pathname;
const links = JSON.parse(readFileSync(`${publicRoot}/.well-known/assetlinks.json`, 'utf8'));

test('Digital Asset Links: the Android app may open this site without the browser bar', () => {
  assert.ok(Array.isArray(links) && links.length >= 1);
  for (const link of links) {
    assert.deepEqual(link.relation, ['delegate_permission/common.handle_all_urls']);
    assert.equal(link.target.namespace, 'android_app');
    assert.match(link.target.package_name, /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/, 'a valid Android package name');
    assert.ok(link.target.sha256_cert_fingerprints.length >= 1);
    for (const fingerprint of link.target.sha256_cert_fingerprints) assert.match(fingerprint, /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/, 'a SHA-256 certificate fingerprint');
  }
});

test('Digital Asset Links: the test package and the final package (same keystore) are both listed, each once', () => {
  const packages = links.map((link) => link.target.package_name);
  assert.deepEqual(packages.sort(), ['ir.ac.pnu.news', 'ir.myecity.news.twa']);
  assert.equal(new Set(packages).size, packages.length);
});

test('Digital Asset Links: the server hands the file out as JSON, never cached for good (so a new key can be added at once)', async () => {
  const assets = await createStaticAssets(publicRoot);
  const asset = assets.get('/.well-known/assetlinks.json');
  assert.ok(asset, 'the dot-directory is not skipped by the static server');
  assert.match(asset.contentType, /^application\/json/);
  assert.deepEqual(JSON.parse(asset.body.toString('utf8')), links);
  const staticSource = readFileSync(new URL('../src/lib/static.js', import.meta.url), 'utf8');
  assert.match(staticSource, /immutablePath\(assetPath\) \? 'public, max-age=31536000, immutable' : 'no-cache'/);
});
