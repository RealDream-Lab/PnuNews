import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { watermarkExistingImages } from '../scripts/watermark-existing-images.js';

const widths = [400, 800, 1280];

function fakePool(initialStoredName) {
  const references = { attachments: [initialStoredName], advertisements: [initialStoredName] };
  return {
    references,
    async query() {
      return [[...new Set([...references.attachments, ...references.advertisements])].map((stored_name) => ({ stored_name }))];
    },
    async getConnection() {
      return {
        async beginTransaction() {},
        async execute(sql, [next, previous]) {
          const table = sql.startsWith('UPDATE attachments') ? references.attachments : references.advertisements;
          let affectedRows = 0;
          for (let index = 0; index < table.length; index += 1) {
            if (table[index] === previous) {
              table[index] = next;
              affectedRows += 1;
            }
          }
          return [{ affectedRows }];
        },
        async commit() {},
        async rollback() {},
        release() {},
      };
    },
  };
}

test('existing-image migration is dry-run by default, creates new watermarked URLs, updates references, and skips on rerun', async () => {
  const uploadRoot = await mkdtemp(path.join(os.tmpdir(), 'pnu-existing-watermark-'));
  const oldStoredName = `img/2026/12/${'a'.repeat(32)}`;
  const oldDirectory = path.join(uploadRoot, 'img', '2026', '12');
  await mkdir(oldDirectory, { recursive: true });

  try {
    for (const width of widths) {
      const bytes = Buffer.from(`plain-${width}`);

      await writeFile(path.join(oldDirectory, `${'a'.repeat(32)}-${width}.webp`), bytes);
    }
    const pool = fakePool(oldStoredName);
    const watermark = async (buffer) => ({ buffer: Buffer.concat([buffer, Buffer.from('|wm')]) });

    const preview = await watermarkExistingImages({ pool, uploadRoot, logger: () => {}, watermark });
    assert.deepEqual(preview, { total: 1, planned: 1, processed: 0, skipped: 0, failed: 0 });
    assert.deepEqual(pool.references.attachments, [oldStoredName]);

    const applied = await watermarkExistingImages({ pool, uploadRoot, apply: true, logger: () => {}, watermark });
    assert.deepEqual(applied, { total: 1, planned: 0, processed: 1, skipped: 0, failed: 0 });
    const newStoredName = pool.references.attachments[0];
    assert.notEqual(newStoredName, oldStoredName);
    assert.equal(pool.references.advertisements[0], newStoredName);
    assert.equal(await readFile(path.join(oldDirectory, `${'a'.repeat(32)}-800.webp`), 'utf8'), 'plain-800');
    for (const width of widths) {
      assert.equal(await readFile(path.join(uploadRoot, `${newStoredName}-${width}.webp`), 'utf8'), `plain-${width}|wm`);
    }
    assert.equal(await readFile(path.join(uploadRoot, `${newStoredName}.watermark-v1`), 'utf8'), 'v1\n');

    const rerun = await watermarkExistingImages({ pool, uploadRoot, apply: true, logger: () => {}, watermark });
    assert.deepEqual(rerun, { total: 1, planned: 0, processed: 0, skipped: 1, failed: 0 });
    assert.equal(pool.references.attachments[0], newStoredName);
  } finally {
    await rm(uploadRoot, { recursive: true, force: true });
  }
});
