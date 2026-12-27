import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import sharp from 'sharp';

const iconRoot = new URL('../public/icons/', import.meta.url);
const transparentPngs = [
  'pnu-logo.v5.png', 'pnu-icon-192.v5.png', 'pnu-icon-512.v5.png',
  'apple-touch-icon.v5.png', 'favicon-16.v5.png', 'favicon-32.v5.png',
  'favicon-48.v5.png', 'favicon-96.v5.png', 'pnu-maskable-192.v5.png',
  'pnu-maskable-512.v5.png', 'pnu-notification-badge.v5.png',
  'pnu-notification-icon.v5.png',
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

test('both ICO files contain transparent PNG variants at every size', async () => {
  for (const name of ['favicon.v5.ico', '../favicon.ico']) {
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
