import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';

const MAX_PIXELS = 40_000_000;
const VARIANT_WIDTHS = [400, 800, 1280];
const WATERMARK_VERSION = 'v1';
let watermarkAssetPromise;
let activeJobs = 0;
const waitingJobs = [];

async function withImageSlot(task) {
  if (activeJobs >= 2) await new Promise((resolve) => waitingJobs.push(resolve));
  activeJobs += 1;
  try {
    return await task();
  } finally {
    activeJobs -= 1;
    waitingJobs.shift()?.();
  }
}

function colorHex({ r, g, b }) {
  return `#${[r, g, b].map((channel) => Math.round(channel).toString(16).padStart(2, '0')).join('')}`;
}

function dateSegments(now) {
  const date = now instanceof Date ? now : new Date(now);
  return {
    year: String(date.getUTCFullYear()),
    month: String(date.getUTCMonth() + 1).padStart(2, '0'),
  };
}

export function detectImageMime(header) {
  if (!Buffer.isBuffer(header)) header = Buffer.from(header);
  if (header.length >= 3 && header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff) return 'image/jpeg';
  if (header.length >= 8 && header.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (header.length >= 12 && header.toString('ascii', 0, 4) === 'RIFF' && header.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  if (header.length >= 12 && header.toString('ascii', 4, 8) === 'ftyp' && /^(heic|heix|hevc|hevx|mif1|msf1|heif)$/.test(header.toString('ascii', 8, 12))) return 'image/heic';
  return null;
}

async function watermarkOverlay(width, height) {
  watermarkAssetPromise ??= (async () => {
    const logo = await readFile(new URL('../../public/brand/pnunews-watermark.png', import.meta.url));
    const metadata = await sharp(logo).metadata();
    if (!metadata.width || !metadata.height || !metadata.hasAlpha) throw new Error('فایل واترمارک باید تصویر PNG شفاف و معتبر باشد.');
    return { logo, aspectRatio: metadata.height / metadata.width };
  })().catch((error) => {
    watermarkAssetPromise = null;
    throw error;
  });
  const { logo, aspectRatio } = await watermarkAssetPromise;
  const scale = width / 1280;
  const tileWidth = 330 * scale;
  const tileHeight = 245 * scale;
  const logoWidth = 240 * scale;
  const logoHeight = logoWidth * aspectRatio;
  const logoData = logo.toString('base64');
  return Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><defs><pattern id="watermark" width="${tileWidth}" height="${tileHeight}" patternUnits="userSpaceOnUse" patternTransform="rotate(-27)"><image href="data:image/png;base64,${logoData}" x="${(tileWidth - logoWidth) / 2}" y="${(tileHeight - logoHeight) / 2}" width="${logoWidth}" height="${logoHeight}" opacity="0.09"/></pattern></defs><rect width="100%" height="100%" fill="url(#watermark)"/></svg>`);
}

async function encodePixels(data, info, quality, { watermark = true } = {}) {
  let pipeline = sharp(data, { raw: { width: info.width, height: info.height, channels: info.channels } });
  if (watermark) pipeline = pipeline.composite([{ input: await watermarkOverlay(info.width, info.height) }]);
  const output = await pipeline.webp({ quality, effort: 4 }).toBuffer({ resolveWithObject: true });
  return { buffer: output.data, width: output.info.width, height: output.info.height, sizeBytes: output.info.size };
}

export async function watermarkImageBuffer(inputBuffer, { quality = 90 } = {}) {
  const { data, info } = await sharp(inputBuffer, { limitInputPixels: MAX_PIXELS, failOn: 'error' })
    .rotate()
    .raw()
    .toBuffer({ resolveWithObject: true });
  return encodePixels(data, info, quality);
}

export async function processImage(inputPath, uploadRoot, { kind = 'image', now = new Date(), watermark = true } = {}) {
  return withImageSlot(async () => {
    const source = sharp(inputPath, { limitInputPixels: MAX_PIXELS, failOn: 'error' });
    const metadata = await source.metadata();
    if (!['jpeg', 'png', 'webp', 'heif'].includes(metadata.format) || !metadata.width || !metadata.height) {
      throw new Error('فرمت تصویر پشتیبانی نمی‌شود.');
    }
    if (metadata.width * metadata.height > MAX_PIXELS) throw new Error('ابعاد تصویر از حد مجاز بیشتر است.');
    if (metadata.format === 'heif' && !sharp.format.heif.input.file) {
      throw new Error('پردازش HEIC در این محیط پشتیبانی نمی‌شود.');
    }
    const stats = await sharp(inputPath, { limitInputPixels: MAX_PIXELS }).stats();
    const dominantColor = colorHex(stats.dominant);
    const { year, month } = dateSegments(now);
    const directory = path.join(uploadRoot, 'img', year, month);
    const baseName = randomBytes(16).toString('hex');
    await mkdir(directory, { recursive: true });
    const variants = [];
    const generatedPaths = [];
    const watermarkMarker = watermark ? path.join(directory, `${baseName}.watermark-${WATERMARK_VERSION}`) : null;
    let markerCreated = false;

    try {
      for (const width of VARIANT_WIDTHS) {
        const fileName = `${baseName}-${width}.webp`;
        const outputPath = path.join(directory, fileName);
        const pipeline = sharp(inputPath, { limitInputPixels: MAX_PIXELS, failOn: 'error' }).rotate();
        if (kind === 'cover') {
          // The whole picture is kept: a cover is never cropped here. The reader frames it (a picture that is not 16:9
          // is shown whole over a blurred copy of itself). A very tall picture is limited to twice the width of its 400/800/1280 px box.
          pipeline.resize({ width, height: width * 2, fit: 'inside', withoutEnlargement: true });
        } else {
          pipeline.resize({ width, fit: 'inside' });
        }
        const { data, info: pixelInfo } = await pipeline.raw().toBuffer({ resolveWithObject: true });
        const output = await encodePixels(data, pixelInfo, 75, { watermark });
        generatedPaths.push(outputPath);
        await writeFile(outputPath, output.buffer);
        variants.push({
          width: output.width,
          height: output.height,
          sizeBytes: output.sizeBytes,
          fileName,
          path: outputPath,
        });
      }
      if (watermark) {
        await writeFile(watermarkMarker, `${WATERMARK_VERSION}\n`, { flag: 'wx' });
        markerCreated = true;
      }
    } catch (error) {
      await Promise.all(generatedPaths.map((filePath) => rm(filePath, { force: true })));
      if (markerCreated) await rm(watermarkMarker, { force: true });
      throw error;
    }

    const largest = variants.at(-1);
    return {
      storedName: `img/${year}/${month}/${baseName}`,
      mime: 'image/webp',
      sizeBytes: variants.reduce((sum, variant) => sum + variant.sizeBytes, 0),
      width: largest.width,
      height: largest.height,
      dominantColor,
      variants,
    };
  });
}
