import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import sharp from 'sharp';

const iconRoot = new URL('../public/icons/', import.meta.url);
const transparentPngs = [
  'pnu-logo.v6.png', 'pnu-icon-192.v6.png', 'pnu-icon-512.v6.png',
  'apple-touch-icon.v6.png', 'favicon-16.v6.png', 'favicon-32.v6.png',
  'favicon-48.v6.png', 'favicon-96.v6.png', 'pnu-maskable-192.v6.png',
  'pnu-maskable-512.v6.png', 'pnu-notification-badge.v6.png',
  'pnu-notification-icon.v6.png', 'pnu-monochrome-512.v6.png',
  ...Array.from({ length: 9 }, (_, index) => `pnu-notification-count-${index + 1}.v1.png`),
  'pnu-notification-count-9plus.v1.png',
];

async function assertTransparentCorner(bytes, name) {
  const { data, info } = await sharp(bytes).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const corners = [0, info.width - 1, (info.height - 1) * info.width, info.width * info.height - 1];
  for (const index of corners) assert.equal(data[index * 4 + 3], 0, `${name} corner ${index} should be transparent`);
  assert.ok(data.some((value, index) => index % 4 === 3 && value === 255), `${name} should retain opaque logo pixels`);
}

test('PWA, favicon, brand, and notification PNG icons have transparent outer backgrounds', async () => {
  for (const name of transparentPngs) await assertTransparentCorner(await readFile(new URL(name, iconRoot)), name);
});

test('the push badge count PNGs use white Vazirmatn glyphs on transparent backgrounds', async () => {
  const counts = [...Array.from({ length: 9 }, (_, index) => `pnu-notification-count-${index + 1}.v1.png`), 'pnu-notification-count-9plus.v1.png'];
  for (const name of counts) {
    const { data, info } = await sharp(await readFile(new URL(name, iconRoot))).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    assert.equal(info.width, 96, `${name} width`);
    assert.equal(info.height, 96, `${name} height`);
    for (let offset = 0; offset < data.length; offset += 4) {
      if (data[offset + 3] === 0) continue;
      assert.deepEqual([...data.subarray(offset, offset + 3)], [255, 255, 255], `${name} visible pixels are white for Android tinting`);
    }
  }
});

test('the large push icon has a uniform light field around the brand mark, not a dark circular backdrop', async () => {
  const { data, info } = await sharp(await readFile(new URL('pnu-notification-icon.v8.png', iconRoot))).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  assert.equal(info.width, 256);
  assert.equal(info.height, 256);
  for (let offset = 3; offset < data.length; offset += 4) assert.equal(data[offset], 255, 'every pixel should be opaque');
  const light = [244, 247, 251];
  const backgroundSamples = [
    0,
    info.width - 1,
    (info.height - 1) * info.width,
    info.height * info.width - 1,
    8 * info.width + 128,
    247 * info.width + 128,
  ];
  for (const index of backgroundSamples)
    assert.deepEqual([...data.subarray(index * 4, index * 4 + 3)], light, `pixel ${index} stays on the light background`);
});

test('the monochrome PWA icon has a single brand color and is declared in each manifest', async () => {
  const { data } = await sharp(await readFile(new URL('pnu-monochrome-512.v6.png', iconRoot))).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  for (let index = 0; index < data.length; index += 4) {
    if (data[index + 3] === 0) continue;
    assert.deepEqual([...data.subarray(index, index + 3)], [11, 18, 32]);
  }
  const manifests = [
    '../manifest.webmanifest', '../manifest-dark.webmanifest', '../manifest-mobile.webmanifest',
    '../manifest-mobile-dark.webmanifest', '../manifest-phone.webmanifest', '../manifest-phone-dark.webmanifest',
    '../dashboard/manifest.webmanifest', '../dashboard/manifest-dark.webmanifest',
    '../dashboard/manifest-mobile.webmanifest', '../dashboard/manifest-mobile-dark.webmanifest',
  ];
  for (const path of manifests) {
    const manifest = JSON.parse(await readFile(new URL(path, iconRoot), 'utf8'));
    assert.ok(manifest.icons.some((icon) => icon.purpose === 'monochrome' && icon.src === '/icons/pnu-monochrome-512.v6.png?rev=appstore'), path);
  }
});

test('both ICO files contain transparent PNG variants at every size', async () => {
  for (const name of ['favicon.v6.ico', '../favicon.ico']) {
    const bytes = await readFile(new URL(name, iconRoot));
    assert.equal(bytes.readUInt16LE(0), 0);
    assert.equal(bytes.readUInt16LE(2), 1);
    const count = bytes.readUInt16LE(4);
    assert.ok(count > 0);
    for (let index = 0; index < count; index += 1) {
      const entry = 6 + index * 16;
      const length = bytes.readUInt32LE(entry + 8);
      const offset = bytes.readUInt32LE(entry + 12);
      await assertTransparentCorner(bytes.subarray(offset, offset + length), `${name} variant ${index}`);
    }
  }
});
