import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import express from 'express';
import { startLiveCapture } from '../src/live-transcripts/capture.js';
import { createLiveTranscriptsEngine } from '../src/live-transcripts/engine.js';
import { createPublicRouter } from '../src/routes/public.js';

async function withServer(router, callback) {
  const server = http.createServer(express().use(router));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    await callback(`http://127.0.0.1:${server.address().port}`);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

test('live transcript archive paginates only ready items and serves plain text downloads', async () => {
  const events = new EventEmitter();
  const readyRows = Array.from({ length: 21 }, (_, index) => ({
    id: 21 - index,
    title: `برنامه ${21 - index}`,
    started_at: '2026-12-31T10:00:00Z',
    ended_at: '2026-12-31T11:00:00Z',
  }));
  const pool = {
    async query(sql) {
      if (sql.includes('FROM live_transcripts')) return [readyRows, []];
      throw new Error(`unexpected query: ${sql}`);
    },
  };
  const router = createPublicRouter({
    pool,
    config: { publicUrl: 'https://news.example.ir' },
    events,
  });

  await withServer(router, async (base) => {
    const listResponse = await fetch(`${base}/api/public/live-transcripts`);
    assert.equal(listResponse.status, 200);
    assert.equal(listResponse.headers.get('cache-control'), 'no-store');
    const list = await listResponse.json();
    assert.equal(list.items.length, 20);
    assert.equal(list.items[0].id, 21);
    assert.equal(list.next_cursor, '2');

    const invalidCursor = await fetch(`${base}/api/public/live-transcripts?before=0`);
    assert.equal(invalidCursor.status, 400);

    pool.query = async (sql) => {
      if (sql.includes('WHERE id = ? AND status =')) {
        return [[{
          title: 'برنامه\nویژه',
          started_at: '2026-12-31 10:00',
          ended_at: '2026-12-31 11:00',
          transcript: 'متن برنامه\nادامهٔ متن',
        }], []];
      }
      throw new Error(`unexpected query: ${sql}`);
    };
    const downloadResponse = await fetch(`${base}/api/public/live-transcripts/7/download`);
    assert.equal(downloadResponse.status, 200);
    assert.match(downloadResponse.headers.get('content-type'), /text\/plain; charset=utf-8/);
    assert.match(downloadResponse.headers.get('content-disposition'), /live-program-7\.txt/);
    assert.match(await downloadResponse.text(), /عنوان: برنامه ویژه\nشروع: 2026-12-31 10:00 UTC/);
  });
});

test('the engine opens one session for a live broadcast and publishes it after the live flag clears', async () => {
  let live = true;
  let inserted = 0;
  const statuses = [];
  let finishCapture;
  const pool = {
    async query() {
      return [[
        { k: 'radio_enabled', v: '1' },
        { k: 'radio_title', v: 'رادیو پیام‌نور' },
        { k: 'radio_stream_url', v: 'https://radio.example/live.mp3' },
        { k: 'radio_nowplaying_url', v: 'https://radio.example/api/nowplaying' },
      ], []];
    },
    async execute(sql, params = []) {
      if (sql.includes("WHERE status = 'recording'")) return [{ affectedRows: 0 }, []];
      if (sql.includes('INSERT INTO live_transcripts')) {
        inserted += 1;
        return [{ insertId: 42 }, []];
      }
      if (sql.includes("SET transcript = CONCAT")) return [{ affectedRows: 1 }, []];
      if (sql.includes('SET status = IF')) {
        statuses.push(params[0] === 'complete' ? 'ready' : params[0]);
        return [{ affectedRows: 1 }, []];
      }
      throw new Error(`unexpected statement: ${sql}`);
    },
  };
  const engine = createLiveTranscriptsEngine({
    pool,
    config: { publicUrl: 'https://news.example.ir', radioTrustedHosts: [] },
    pollIntervalMs: 5,
    statusReader: async () => live,
    captureFactory: async ({ appendText }) => {
      await appendText('متن برنامه');
      const done = new Promise((resolve) => { finishCapture = resolve; });
      return { done, stop: async () => finishCapture() };
    },
    logger: { info() {}, error(message) { throw new Error(message); } },
  });

  await engine.start();
  assert.equal(inserted, 1);
  live = false;
  const deadline = Date.now() + 1000;
  while (!statuses.length && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  await engine.stop();
  assert.deepEqual(statuses, ['ready']);
});

test('live capture streams audio to the worker and persists committed lines on a graceful stop', async () => {
  const transcriptLines = [];
  let workerArgs;
  const fetchImpl = async () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array([1, 2, 3]));
    },
  }), { headers: { 'content-type': 'audio/mpeg' } });
  const spawnImpl = (_path, args) => {
    workerArgs = args;
    const worker = new EventEmitter();
    worker.stdin = new PassThrough();
    worker.stdout = new PassThrough();
    worker.stderr = new PassThrough();
    worker.kill = () => true;
    worker.stdin.once('finish', () => {
      worker.stdout.end('  متن نهایی  \n');
      worker.stderr.end();
      setImmediate(() => worker.emit('close', 0, null));
    });
    return worker;
  };
  const capture = await startLiveCapture({
    streamUrl: 'https://radio.example/live.mp3',
    config: { publicUrl: 'https://news.example.ir' },
    fetchImpl,
    resolvesPublic: async () => true,
    workerPath: '/worker',
    modelPath: '/models/fa.tzf',
    vadPath: '/models/vad.onnx',
    appendText: async (line) => transcriptLines.push(line),
    spawnImpl,
  });
  await capture.stop();
  assert.deepEqual(workerArgs, ['/models/fa.tzf', '/models/vad.onnx', 'mp3']);
  assert.deepEqual(transcriptLines, ['متن نهایی']);
});

test('live capture rejects a non-audio response instead of feeding an error page to ASR', async () => {
  await assert.rejects(startLiveCapture({
    streamUrl: 'https://radio.example/live',
    config: { publicUrl: 'https://news.example.ir' },
    fetchImpl: async () => new Response('<html>not found</html>', { headers: { 'content-type': 'text/html' } }),
    resolvesPublic: async () => true,
    workerPath: '/worker',
    modelPath: '/models/fa.tzf',
    vadPath: '/models/vad.onnx',
    appendText: async () => {},
    spawnImpl: () => { throw new Error('worker must not be started'); },
  }), /unsupported content type/);
});
