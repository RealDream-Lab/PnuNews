import { spawn } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { StringDecoder } from 'node:string_decoder';

export const AUDIO_EXTENSIONS = new Set(['aac', 'flac', 'm4a', 'mp3', 'ogg', 'wav']);
export const MAX_TRANSCRIPT_BYTES = 4 * 1024 * 1024;
const TRANSCRIPTION_TIMEOUT_MS = 30 * 60_000;

const faNumber = new Intl.NumberFormat('fa-IR');
const faDigitString = (value) => String(value).replace(/\d/g, (digit) => '۰۱۲۳۴۵۶۷۸۹'[digit]);

export class TranscriptionError extends Error {
  constructor(message, status = 500) {
    super(message);
    this.status = status;
  }
}

export function audioExtension(filename) {
  const extension = String(filename ?? '').split('.').at(-1)?.toLowerCase();
  return AUDIO_EXTENSIONS.has(extension) ? extension : null;
}

export function transcribeAudioFile({
  filePath,
  extension,
  workerPath,
  modelPath,
  vadPath,
  spawnImpl = spawn,
  timeoutMs = TRANSCRIPTION_TIMEOUT_MS,
}) {
  return new Promise((resolve, reject) => {
    let worker;
    try {
      worker = spawnImpl(workerPath, [modelPath, vadPath, extension], {
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch {
      reject(new TranscriptionError('راه‌اندازی موتور استخراج متن ممکن نشد.', 503));
      return;
    }

    let settled = false;
    let output = '';
    let outputBytes = 0;
    let stderr = '';
    const decoder = new StringDecoder('utf8');
    const input = createReadStream(filePath);
    const timeout = setTimeout(() => {
      fail(new TranscriptionError('پردازش فایل بیش از زمان مجاز طول کشید.', 504));
    }, timeoutMs);

    function fail(error) {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      input.destroy();
      worker.stdin.destroy();
      worker.kill('SIGTERM');
      reject(error);
    }

    worker.stdout.on('data', (chunk) => {
      outputBytes += chunk.length;
      if (outputBytes > MAX_TRANSCRIPT_BYTES) {
        fail(new TranscriptionError('متن استخراج‌شده از حد مجاز بزرگ‌تر است.', 413));
        return;
      }
      output += decoder.write(chunk);
    });
    worker.stderr.on('data', (chunk) => {
      stderr = (stderr + chunk.toString('utf8')).slice(-2000);
    });
    worker.once('error', () => {
      fail(new TranscriptionError('موتور استخراج متن در دسترس نیست؛ تنظیمات مدل را بررسی کنید.', 503));
    });
    worker.once('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (code !== 0) {
        reject(new TranscriptionError(
          stderr.trim()
            ? 'پردازش صوت ناموفق بود؛ فرمت فایل یا نصب مدل را بررسی کنید.'
            : 'پردازش صوت ناموفق بود؛ فرمت فایل را بررسی کنید.',
          422,
        ));
        return;
      }
      output += decoder.end();
      resolve(output.trim());
    });
    input.once('error', () => {
      fail(new TranscriptionError('خواندن فایل بارگذاری‌شده ناموفق بود.', 500));
    });
    worker.stdin.once('error', () => {
      if (!settled) fail(new TranscriptionError('ارسال فایل به موتور استخراج متن ناموفق بود.', 422));
    });
    input.pipe(worker.stdin);
  });
}

function formatDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return 'نامشخص';
  const total = Math.floor(seconds);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const remainder = total % 60;
  return faDigitString(hours > 0
    ? `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(remainder).padStart(2, '0')}`
    : `${String(minutes).padStart(2, '0')}:${String(remainder).padStart(2, '0')}`);
}

export function transcriptDocument({ transcript, filename, extension, sizeBytes, durationSeconds, createdAt = new Date() }) {
  const cleanTranscript = String(transcript ?? '').trim();
  const safeFilename = String(filename ?? 'audio')
    .replace(/[\u0000-\u001f\u007f\r\n]/g, ' ')
    .trim()
    .slice(0, 255) || 'audio';
  const words = cleanTranscript ? cleanTranscript.split(/\s+/u).length : 0;
  const characters = [...cleanTranscript].length;
  const lines = cleanTranscript ? cleanTranscript.split(/\r?\n/u).length : 0;
  const stats = {
    words,
    characters,
    lines,
    sizeBytes,
    durationSeconds: Number.isFinite(durationSeconds) ? durationSeconds : null,
  };
  const header = [
    `نام فایل: ${safeFilename}`,
    `فرمت صوت: ${String(extension ?? '').toUpperCase()}`,
    `حجم فایل: ${faNumber.format(sizeBytes)} بایت`,
    `مدت صوت: ${formatDuration(durationSeconds)}`,
    `تاریخ استخراج: ${createdAt.toISOString()}`,
    `تعداد واژه‌ها: ${faNumber.format(words)}`,
    `تعداد نویسه‌ها: ${faNumber.format(characters)}`,
    `تعداد سطرها: ${faNumber.format(lines)}`,
    '',
    'متن استخراج‌شده:',
    '----------------------------------------',
    cleanTranscript,
  ];
  return { text: header.join('\n'), stats };
}
