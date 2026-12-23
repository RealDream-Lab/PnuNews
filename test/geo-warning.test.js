import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import test from 'node:test';
import express from 'express';
import { normalizeGeoIp } from '../src/lib/geoip.js';
import { createPublicRouter } from '../src/routes/public.js';

test('GeoIP input accepts IP addresses and unwraps IPv4-mapped IPv6', () => {
  assert.equal(normalizeGeoIp('203.0.113.10'), '203.0.113.10');
  assert.equal(normalizeGeoIp('::ffff:203.0.113.10'), '203.0.113.10');
  assert.equal(normalizeGeoIp('2001:db8::1'), '2001:db8::1');
  assert.equal(normalizeGeoIp('not-an-ip'), null);
  assert.equal(normalizeGeoIp(''), null);
});

async function withServer(geoCountryLookup, callback) {
  const app = express();
  app.use(createPublicRouter({
    pool: {},
    config: { publicUrl: 'http://localhost' },
    events: new EventEmitter(),
    geoCountryLookup,
  }));
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    await callback(`http://127.0.0.1:${server.address().port}/api/public/geo-status`);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

test('GeoIP status endpoint returns only a country code and is never cached', async () => {
  let seenIp;
  await withServer(async (ip) => { seenIp = ip; return 'DE'; }, async (url) => {
    const response = await fetch(url);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await response.json(), { country_code: 'DE' });
  });
  assert.equal(seenIp, '127.0.0.1');
});

test('GeoIP status endpoint fails open for unknown location, invalid codes, and lookup errors', async () => {
  for (const geoCountryLookup of [async () => null, async () => 'IRAN', async () => { throw new Error('database unavailable'); }]) {
    await withServer(geoCountryLookup, async (url) => {
      const response = await fetch(url);
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { country_code: null });
    });
  }
});

test('reader checks GeoIP status asynchronously and warns only for non-Iran country codes', async () => {
  const { readFileSync } = await import('node:fs');
  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const script = readFileSync(new URL(`../public/reader/app.v${version}.js`, import.meta.url), 'utf8');
  assert.match(script, /void checkGeoStatus\(\);/);
  assert.match(script, /countryCode === 'IR'/);
  assert.match(script, /dialog\.showModal\(\)/);
  assert.match(script, /نشانی IP شما خارج از ایران شناسایی شده است/);
  assert.match(script, /catch \{\s*\/\/ GeoIP is an optional heads-up/);
});
