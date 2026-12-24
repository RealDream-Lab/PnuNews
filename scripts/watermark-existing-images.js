import { randomBytes } from 'node:crypto';
import { access, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createPool } from '../src/db.js';
import { loadConfig } from '../src/config.js';
import { watermarkImageBuffer } from '../src/lib/images.js';

const WATERMARK_VERSION = 'v1';
const WIDTHS = [400, 800, 1280];
const STORED_NAME = /^img\/\d{4}\/(?:0[1-9]|1[0-2])\/[a-f\d]{32}$/i;
const REFERENCES_SQL = `
  SELECT stored_name FROM attachments
  WHERE kind IN ('cover','image') AND mime = 'image/webp' AND stored_name LIKE 'img/%'
  UNION
  SELECT cover_stored_name AS stored_name FROM advertisements
  WHERE cover_stored_name LIKE 'img/%'
  ORDER BY stored_name
`;

async function exists(filePath) {
  try {
    await access(filePath);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

function pathsForStoredName(uploadRoot, storedName, widths = WIDTHS) {
  const relativeDirectory = path.posix.dirname(storedName);
  const baseName = path.posix.basename(storedName);
  return widths.map((width) => path.join(uploadRoot, ...relativeDirectory.split('/'), `${baseName}-${width}.webp`));
}

async function nextStoredName(uploadRoot, oldStoredName) {
  const directory = path.posix.dirname(oldStoredName);
  let storedName;
  let candidates;
  do {
    storedName = `${directory}/${randomBytes(16).toString('hex')}`;
    candidates = pathsForStoredName(uploadRoot, storedName);
  } while (await Promise.all(candidates.map(exists)).then((results) => results.some(Boolean)));
  return { storedName, candidates };
}

async function watermarkOne({ pool, uploadRoot, storedName, apply, logger, watermark = watermarkImageBuffer }) {
  if (!STORED_NAME.test(storedName)) throw new Error('مسیر تصویر در دیتابیس معتبر نیست.');
  const sourcePaths = pathsForStoredName(uploadRoot, storedName);
  const missing = [];
  for (let index = 0; index < sourcePaths.length; index += 1) {
    if (!(await exists(sourcePaths[index]))) missing.push(WIDTHS[index]);
  }
  if (missing.length) throw new Error(`نسخهٔ تصویر با اندازهٔ ${missing.join('، ')} پیدا نشد.`);

  const oldMarker = path.join(uploadRoot, ...storedName.split('/')) + `.watermark-${WATERMARK_VERSION}`;
  if (await exists(oldMarker)) return 'skipped';
  if (!apply) {
    logger(`پیش‌نمایش: ${storedName} (${WIDTHS.join('/')} پیکسل)`);
    return 'planned';
  }

  const { storedName: newStoredName, candidates: outputPaths } = await nextStoredName(uploadRoot, storedName);
  const newMarker = path.join(uploadRoot, ...newStoredName.split('/')) + `.watermark-${WATERMARK_VERSION}`;
  const createdPaths = [];
  let markerCreated = false;
  let committed = false;
  try {
    for (let index = 0; index < sourcePaths.length; index += 1) {
      const original = await readFile(sourcePaths[index]);
      const result = await watermark(original, { quality: 90 });
      const temporaryPath = `${outputPaths[index]}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
      await writeFile(temporaryPath, result.buffer, { flag: 'wx' });
      try {
        await rename(temporaryPath, outputPaths[index]);
        createdPaths.push(outputPaths[index]);
      } catch (error) {
        await rm(temporaryPath, { force: true });
        throw error;
      }
    }

    await writeFile(newMarker, `${WATERMARK_VERSION}\n`, { flag: 'wx' });
    markerCreated = true;

    const connection = await pool.getConnection();
    try {
      await connection.beginTransaction();
      const [attachments] = await connection.execute(
        "UPDATE attachments SET stored_name = ? WHERE stored_name = ? AND kind IN ('cover','image') AND mime = 'image/webp'",
        [newStoredName, storedName],
      );
      const [advertisements] = await connection.execute(
        'UPDATE advertisements SET cover_stored_name = ? WHERE cover_stored_name = ?',
        [newStoredName, storedName],
      );
      if (Number(attachments.affectedRows ?? 0) + Number(advertisements.affectedRows ?? 0) < 1) {
        throw new Error('ارجاع تصویر در دیتابیس دیگر وجود ندارد؛ هیچ تغییری ثبت نشد.');
      }
      await connection.commit();
      committed = true;
    } catch (error) {
      await connection.rollback().catch(() => {});
      throw error;
    } finally {
      connection.release();
    }

    logger(`واترمارک شد: ${storedName} -> ${newStoredName}`);
    return 'processed';
  } catch (error) {
    if (!committed) {
      await Promise.all(createdPaths.map((filePath) => rm(filePath, { force: true })));
      if (markerCreated) await rm(newMarker, { force: true });
    }
    throw error;
  }
}

export async function watermarkExistingImages({ pool, uploadRoot, apply = false, logger = () => {}, watermark = watermarkImageBuffer }) {
  const [rows] = await pool.query(REFERENCES_SQL);
  const storedNames = [...new Set(rows.map((row) => String(row.stored_name ?? '')).filter(Boolean))];
  const result = { total: storedNames.length, planned: 0, processed: 0, skipped: 0, failed: 0 };
  for (const storedName of storedNames) {
    try {
      const status = await watermarkOne({ pool, uploadRoot: path.resolve(uploadRoot), storedName, apply, logger, watermark });
      result[status] += 1;
    } catch (error) {
      result.failed += 1;
      logger(`ناموفق (${storedName}): ${error.message}`);
    }
  }
  return result;
}

function printUsage() {
  console.info('Usage: npm run watermark:existing [-- --apply]');
  console.info('Default mode is a dry run. Pass --apply to create watermarked copies and update database references.');
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    printUsage();
  } else if (args.some((arg) => !['--apply', '--dry-run'].includes(arg)) || (args.includes('--apply') && args.includes('--dry-run'))) {
    printUsage();
    process.exitCode = 2;
  } else {
    const config = loadConfig();
    const pool = createPool(config.db);
    try {
      const apply = args.includes('--apply');
      console.info(apply ? 'واترمارک تصاویر قبلی: اجرای واقعی' : 'واترمارک تصاویر قبلی: فقط پیش‌نمایش، بدون تغییر فایل یا دیتابیس');
      const result = await watermarkExistingImages({ pool, uploadRoot: config.uploadDir, apply, logger: console.info });
      console.info(`نتیجه: کل ${result.total}، آماده ${result.planned}، انجام‌شده ${result.processed}، قبلاً واترمارک‌شده ${result.skipped}، ناموفق ${result.failed}`);
      if (result.failed) process.exitCode = 1;
    } catch (error) {
      console.error(`اجرای ابزار واترمارک ناموفق بود: ${error.message}`);
      process.exitCode = 1;
    } finally {
      await pool.end();
    }
  }
}
