import { randomBytes } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { MAX_AUDIO_UPLOAD_BYTES } from '../lib/uploads.js';
import { openRadioStream } from '../lib/nowplaying.js';
import { audioExtension, TranscriptionError } from './file-transcriber.js';

const DOWNLOAD_TIMEOUT_MS = 10 * 60_000;
const EXTENSIONS_BY_MIME = new Map([
  ['audio/aac', 'aac'],
  ['audio/aacp', 'aac'],
  ['audio/flac', 'flac'],
  ['audio/x-flac', 'flac'],
  ['audio/mp4', 'm4a'],
  ['audio/x-m4a', 'm4a'],
  ['audio/mpeg', 'mp3'],
  ['audio/mp3', 'mp3'],
  ['audio/ogg', 'ogg'],
  ['application/ogg', 'ogg'],
  ['audio/wav', 'wav'],
  ['audio/x-wav', 'wav'],
]);

function remoteFileInfo(url, response) {
  const rawName = path.posix.basename(url.pathname);
  let filename = rawName;
  try { filename = decodeURIComponent(rawName); } catch { /* use the encoded path component */ }
  filename = filename.replace(/[\u0000-\u001f\u007f/\\]/g, '').slice(0, 255);
  const pathExtension = audioExtension(filename);
  const contentType = String(response.headers.get('content-type') ?? '')
    .split(';', 1)[0].trim().toLowerCase();
  const mimeExtension = EXTENSIONS_BY_MIME.get(contentType);
  if (contentType && contentType !== 'application/octet-stream' &&
    !contentType.startsWith('audio/') && !mimeExtension) {
    throw new TranscriptionError('نشانی واردشده به یک فایل صوتی اشاره نمی‌کند.', 415);
  }
  if (pathExtension && mimeExtension && pathExtension !== mimeExtension) {
    throw new TranscriptionError('قالب فایل صوتی با نوع پاسخ سرور هم‌خوانی ندارد.', 415);
  }
  const extension = pathExtension ?? mimeExtension;
  if (!extension) {
    throw new TranscriptionError('قالب فایل از نشانی یا نوع پاسخ قابل تشخیص نیست.', 415);
  }
  if (!filename || !pathExtension) filename = `audio.${extension}`;
  return { filename, extension };
}

function mapRemoteError(error, signal) {
  if (error instanceof TranscriptionError) return error;
  if (signal?.aborted) return new TranscriptionError('دریافت فایل از نشانی بیش از زمان مجاز طول کشید.', 504);
  switch (error?.code) {
    case 'internal':
    case 'https':
    case 'unsupported':
      return new TranscriptionError('نشانی باید به یک فایل روی میزبان عمومی و با HTTPS اشاره کند.', 400);
    case 'redirects':
      return new TranscriptionError('نشانی فایل بیش از حد ریدایرکت می‌شود.', 400);
    case 'network':
    case 'status':
      return new TranscriptionError('دریافت فایل صوتی از سرور راه دور ناموفق بود.', 502);
    default:
      return new TranscriptionError('ذخیرهٔ موقت فایل صوتی دریافتی ناموفق بود.', 500);
  }
}

export async function downloadRemoteAudio({
  url: rawUrl,
  uploadRoot,
  publicUrl,
  fetchImpl = fetch,
  resolvesPublic,
  maxBytes = MAX_AUDIO_UPLOAD_BYTES,
  timeoutMs = DOWNLOAD_TIMEOUT_MS,
}) {
  if (typeof rawUrl !== 'string' || rawUrl.length > 2048) {
    throw new TranscriptionError('نشانی فایل معتبر نیست.', 400);
  }
  let url;
  try { url = new URL(rawUrl); } catch { throw new TranscriptionError('نشانی فایل معتبر نیست.', 400); }
  if (url.protocol !== 'https:' || url.username || url.password) {
    throw new TranscriptionError('فقط نشانی HTTPS بدون اطلاعات ورود پذیرفته می‌شود.', 400);
  }
  url.hash = '';

  const temporaryDirectory = path.join(uploadRoot, '.tmp');
  await mkdir(temporaryDirectory, { recursive: true });
  const temporaryPath = path.join(temporaryDirectory, randomBytes(16).toString('hex'));
  let opened;
  let timeout;
  try {
    opened = await openRadioStream(url.href, {
      fetchImpl,
      publicUrl,
      resolvesPublic,
      requireHttps: true,
    });
    const { response, controller, url: finalUrl } = opened;
    timeout = setTimeout(() => controller.abort(new Error('remote audio download timed out')), timeoutMs);
    const { filename, extension } = remoteFileInfo(finalUrl, response);
    const declaredBytes = Number(response.headers.get('content-length'));
    if (Number.isFinite(declaredBytes) && declaredBytes > maxBytes) {
      throw new TranscriptionError('حجم فایل صوتی از حد مجاز ۱۰۰ مگابایت بیشتر است.', 413);
    }
    if (!response.body) throw new TranscriptionError('سرور راه دور فایل خالی فرستاد.', 502);

    let sizeBytes = 0;
    const byteLimit = new Transform({
      transform(chunk, encoding, callback) {
        sizeBytes += chunk.length;
        if (sizeBytes > maxBytes) {
          callback(new TranscriptionError('حجم فایل صوتی از حد مجاز ۱۰۰ مگابایت بیشتر است.', 413));
          return;
        }
        callback(null, chunk);
      },
    });
    await pipeline(
      Readable.fromWeb(response.body),
      byteLimit,
      createWriteStream(temporaryPath, { flags: 'wx', mode: 0o600 }),
      { signal: controller.signal },
    );
    if (!sizeBytes) throw new TranscriptionError('سرور راه دور فایل خالی فرستاد.', 422);
    return { fieldName: 'audio', originalName: filename, temporaryPath, sizeBytes, extension };
  } catch (error) {
    opened?.controller.abort();
    await rm(temporaryPath, { force: true });
    throw mapRemoteError(error, opened?.controller.signal);
  } finally {
    clearTimeout(timeout);
  }
}
