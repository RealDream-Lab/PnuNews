import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fetchLiveBroadcast, makeRadioResolver, resolveNowPlayingUrl } from '../lib/nowplaying.js';
import { startLiveCapture } from './capture.js';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const MAX_TRANSCRIPT_BYTES = 4 * 1024 * 1024;
const STATUS_ERROR_LOG_INTERVAL_MS = 5 * 60_000;
const STATUS_STALE_MS = 2 * 60_000;
const CAPTURE_RETRY_MS = 60_000;

function safeTitle(value) {
  const title = typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 240) : '';
  return title || 'برنامهٔ زندهٔ رادیو پیام‌نور';
}

export function defaultWorkerPath() {
  if (process.env.TINYASR_WORKER_PATH) return process.env.TINYASR_WORKER_PATH;
  const candidates = [
    path.join(ROOT, 'bin', 'live-transcriber'),
    path.join(ROOT, 'tools', 'live-transcriber', 'target', 'release', 'live-transcriber'),
  ];
  return candidates.find((candidate) => existsSync(candidate)) || candidates[0];
}

export const DEFAULT_ASR_MODEL_PATH = path.join(ROOT, 'models', 'tinyasr', 'fa.tzf');
export const DEFAULT_VAD_MODEL_PATH = path.join(ROOT, 'models', 'tinyasr', 'silero_vad.onnx');

async function readRadioSettings(pool) {
  const [rows] = await pool.query(
    "SELECT k, v FROM settings WHERE k IN ('radio_enabled', 'radio_title', 'radio_stream_url', 'radio_nowplaying_url')",
  );
  return Object.fromEntries(rows.map(({ k, v }) => [k, v]));
}

async function appendTranscript(pool, id, line) {
  const [result] = await pool.execute(
    `UPDATE live_transcripts
        SET transcript = CONCAT(transcript, IF(transcript = '', '', '\\n'), ?),
            updated_at = UTC_TIMESTAMP()
      WHERE id = ? AND status = 'recording'
        AND OCTET_LENGTH(transcript) + OCTET_LENGTH(?) + 1 <= ?`,
    [line, id, line, MAX_TRANSCRIPT_BYTES],
  );
  if (Number(result.affectedRows) !== 1) {
    throw new Error(`transcript ${id} is no longer writable or exceeded its size limit`);
  }
}

export function createLiveTranscriptsEngine({
  pool,
  config,
  clock = Date.now,
  fetchImpl = fetch,
  pollIntervalMs = 15_000,
  statusReader = fetchLiveBroadcast,
  captureFactory = startLiveCapture,
  workerPath = defaultWorkerPath(),
  modelPath = DEFAULT_ASR_MODEL_PATH,
  vadPath = DEFAULT_VAD_MODEL_PATH,
  logger = console,
} = {}) {
  const resolvesPublic = makeRadioResolver(config.radioTrustedHosts);
  let timer = null;
  let starting = null;
  let polling = null;
  let active = null;
  let stopped = true;
  let lastStatusSuccessAt = 0;
  let lastStatusErrorAt = 0;
  let retryCaptureAt = 0;

  function logStatusError(error) {
    if (clock() - lastStatusErrorAt < STATUS_ERROR_LOG_INTERVAL_MS) return;
    lastStatusErrorAt = clock();
    logger.error(`Live radio status could not be read: ${error.message}`);
  }

  async function updateStatus(id, status) {
    await pool.execute(
      `UPDATE live_transcripts
          SET status = IF(? = 'complete' AND CHAR_LENGTH(TRIM(transcript)) > 0, 'ready',
                          IF(? = 'complete', 'failed', ?)),
              ended_at = UTC_TIMESTAMP(),
              updated_at = UTC_TIMESTAMP()
        WHERE id = ? AND status = 'recording'`,
      [status, status, status, id],
    );
  }

  async function finishActive(reason, alreadyStopped = false) {
    const current = active;
    if (!current) return;
    active = null;
    let finalReason = reason;
    try {
      if (!alreadyStopped) await current.capture.stop();
      await current.capture.done;
    } catch (error) {
      finalReason = reason === 'complete' ? 'failed' : 'interrupted';
      logger.error(`Live transcript ${current.id} capture stopped with an error: ${error.message}`);
    }
    await updateStatus(current.id, finalReason);
    logger.info(`Live transcript ${current.id} ended (${finalReason}).`);
  }

  function watchCapture(current) {
    current.capture.done.then(
      () => {
        if (active === current) {
          retryCaptureAt = clock() + CAPTURE_RETRY_MS;
          logger.error(`Live transcript ${current.id} worker ended before the live broadcast ended.`);
          void finishActive('interrupted', true).catch((error) => logger.error(`Live transcript ${current.id} could not be finalized: ${error.message}`));
        }
      },
      (error) => {
        if (active === current) {
          retryCaptureAt = clock() + CAPTURE_RETRY_MS;
          logger.error(`Live transcript ${current.id} worker failed: ${error.message}`);
          void finishActive('interrupted', true).catch((finishError) => logger.error(`Live transcript ${current.id} could not be finalized: ${finishError.message}`));
        }
      },
    );
  }

  async function beginCapture(settings, streamUrl, broadcast) {
    const title = safeTitle(broadcast?.title || settings.radio_title);
    const startedAt = typeof broadcast?.startedAt === 'string'
      ? broadcast.startedAt.slice(0, 19).replace('T', ' ')
      : null;
    const [insert] = await pool.execute(
      `INSERT INTO live_transcripts (title, transcript, status, started_at, created_at, updated_at)
       VALUES (?, '', 'recording', COALESCE(?, UTC_TIMESTAMP()), UTC_TIMESTAMP(), UTC_TIMESTAMP())`,
      [title, startedAt],
    );
    const id = Number(insert.insertId);
    try {
      const capture = await captureFactory({
        streamUrl,
        config,
        fetchImpl,
        resolvesPublic,
        workerPath,
        modelPath,
        vadPath,
        appendText: (line) => appendTranscript(pool, id, line),
      });
      const current = { id, streamUrl, capture };
      active = current;
      watchCapture(current);
      logger.info(`Live transcript ${id} started.`);
      if (stopped) await finishActive('interrupted');
    } catch (error) {
      await updateStatus(id, 'failed');
      retryCaptureAt = clock() + CAPTURE_RETRY_MS;
      logger.error(`Live transcript capture could not start: ${error.message}`);
    }
  }

  async function pollOnce() {
    if (stopped) return;
    try {
      const settings = await readRadioSettings(pool);
      if (settings.radio_enabled !== '1') {
        await finishActive('interrupted');
        return;
      }
      const streamUrl = settings.radio_stream_url || '';
      const statusUrl = resolveNowPlayingUrl({
        nowPlayingUrl: settings.radio_nowplaying_url,
        streamUrl,
      });
      if (!statusUrl) throw new Error('radio now-playing URL is not configured');
      const broadcast = await statusReader(statusUrl, {
        fetchImpl,
        publicUrl: config.publicUrl,
        streamUrl,
        resolvesPublic,
      });
      lastStatusSuccessAt = clock();
      lastStatusErrorAt = 0;
      const isLive = typeof broadcast === 'boolean' ? broadcast : broadcast?.isLive;
      if (!isLive) {
        retryCaptureAt = 0;
        await finishActive('complete');
        return;
      }
      if (active && active.streamUrl !== streamUrl) await finishActive('interrupted');
      if (!active && clock() >= retryCaptureAt) await beginCapture(settings, streamUrl, broadcast);
    } catch (error) {
      logStatusError(error);
      if (active && lastStatusSuccessAt && clock() - lastStatusSuccessAt > STATUS_STALE_MS) {
        await finishActive('interrupted');
      }
    }
  }

  function poll() {
    if (polling) return polling;
    polling = pollOnce().finally(() => {
      polling = null;
    });
    return polling;
  }

  return {
    start() {
      if (starting) return starting;
      if (timer) return Promise.resolve();
      stopped = false;
      starting = (async () => {
        await pool.execute(
          `UPDATE live_transcripts
              SET status = 'interrupted',
                  ended_at = COALESCE(ended_at, UTC_TIMESTAMP()),
                  updated_at = UTC_TIMESTAMP()
            WHERE status = 'recording'`,
        );
        if (stopped) return;
        timer = setInterval(() => {
          void poll().catch((error) => logger.error(`Live transcript polling failed: ${error.message}`));
        }, pollIntervalMs);
        timer.unref?.();
        await poll();
      })().finally(() => {
        starting = null;
      });
      return starting;
    },
    async stop() {
      stopped = true;
      clearInterval(timer);
      timer = null;
      try {
        if (starting) await starting;
      } finally {
        if (polling) await polling;
      }
      await finishActive('interrupted');
    },
  };
}
