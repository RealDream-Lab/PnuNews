import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import express from 'express';
import { startLiveCapture } from '../src/live-transcripts/capture.js';
import { createLiveTranscriptsEngine } from '../src/live-transcripts/engine.js';
import { transcribeAudioFile } from '../src/live-transcripts/file-transcriber.js';
import { createAdminRouter } from '../src/routes/admin.js';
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
  const queries = [];
  const pool = {
    async query(sql) {
      queries.push(sql);
      if (sql.includes('COUNT(*)')) return [[{ total_count: readyRows.length }], []];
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
    assert.equal(list.total_count, 21);
    assert.equal(list.next_cursor, '2');
    assert.match(queries[0], /status = 'ready' AND is_enabled = 1/);
    assert.match(queries.find((sql) => sql.includes('COUNT(*)')), /status = 'ready' AND is_enabled = 1/);

    const invalidCursor = await fetch(`${base}/api/public/live-transcripts?before=0`);
    assert.equal(invalidCursor.status, 400);

    readyRows.splice(0, readyRows.length);
    const emptyResponse = await fetch(`${base}/api/public/live-transcripts`);
    const emptyList = await emptyResponse.json();
    assert.equal(emptyList.items.length, 0);
    assert.equal(emptyList.total_count, 0);

    pool.query = async (sql) => {
      if (sql.includes('WHERE id = ? AND status =')) {
        return [[{
          title: 'برنامه\nویژه',
          started_at: '2026-12-31T10:00:15Z',
          ended_at: '2026-12-31T11:00:42Z',
          transcript: 'متن برنامه\nادامهٔ متن',
        }], []];
      }
      throw new Error(`unexpected query: ${sql}`);
    };
    const downloadResponse = await fetch(`${base}/api/public/live-transcripts/7/download`);
    assert.match(queries.at(-1), /status = 'ready' AND is_enabled = 1/);
    assert.equal(downloadResponse.status, 200);
    assert.match(downloadResponse.headers.get('content-type'), /text\/plain; charset=utf-8/);
    assert.match(downloadResponse.headers.get('content-disposition'), /live-program-7\.txt/);
    const download = await downloadResponse.text();
    assert.match(download, /عنوان: برنامه ویژه/);
    assert.match(download, /شروع: .* ۱۳:۳۰:۱۵ \(به وقت تهران\)/);
  });
});

test('the engine opens one session for a live broadcast and publishes it after the live flag clears', async () => {
  let live = true;
  let inserted = 0;
  let insertedParams;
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
        insertedParams = params;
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
    statusReader: async () => live
      ? { isLive: true, title: 'عنوان از اکنون‌پخش', startedAt: '2027-01-01T10:40:00.000Z' }
      : { isLive: false, title: null, startedAt: null },
    captureFactory: async ({ appendText }) => {
      await appendText('متن برنامه');
      const done = new Promise((resolve) => { finishCapture = resolve; });
      return { done, stop: async () => finishCapture() };
    },
    logger: { info() {}, error(message) { throw new Error(message); } },
  });

  await engine.start();
  assert.equal(inserted, 1);
  assert.deepEqual(insertedParams, ['عنوان از اکنون‌پخش', '2027-01-01 10:40:00']);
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

test('file transcription streams audio into the worker and collects its UTF-8 output', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'pnunews-audio-worker-'));
  const filePath = path.join(root, 'sample.wav');
  await writeFile(filePath, 'audio input');
  let args;
  let received = '';
  const spawnImpl = (_workerPath, workerArgs) => {
    args = workerArgs;
    const worker = new EventEmitter();
    worker.stdin = new PassThrough();
    worker.stdout = new PassThrough();
    worker.stderr = new PassThrough();
    worker.kill = () => true;
    worker.stdin.on('data', (chunk) => { received += chunk.toString(); });
    worker.stdin.once('finish', () => {
      worker.stdout.write(Buffer.from('متن '));
      worker.stdout.end(Buffer.from('آزمایشی\n'));
      worker.stderr.end();
      setImmediate(() => worker.emit('close', 0, null));
    });
    return worker;
  };
  try {
    const transcript = await transcribeAudioFile({
      filePath,
      extension: 'wav',
      workerPath: '/worker',
      modelPath: '/models/fa.tzf',
      vadPath: '/models/vad.onnx',
      spawnImpl,
      timeoutMs: 1000,
    });
    assert.deepEqual(args, ['/models/fa.tzf', '/models/vad.onnx', 'wav']);
    assert.equal(received, 'audio input');
    assert.equal(transcript, 'متن آزمایشی');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('only super admins can hide, restore, or permanently delete completed transcripts', async () => {
  const audits = [];
  const statements = [];
  const transcript = {
    id: 42,
    title: 'برنامهٔ آزمایشی',
    status: 'ready',
    is_enabled: 1,
    transcript_length: 120,
  };
  const user = {
    id: 7,
    username: 'admin',
    full_name: 'مدیر',
    role: 'super_admin',
    region_id: 1,
    is_active: 1,
    must_change_password: 0,
    remember: 0,
  };
  const connection = {
    async beginTransaction() {},
    async commit() {},
    async rollback() {},
    release() {},
    async execute(sql, params = []) {
      statements.push(sql);
      if (sql.includes('FOR UPDATE')) return [[{ ...transcript }], []];
      if (sql.includes('UPDATE live_transcripts SET is_enabled')) {
        transcript.is_enabled = params[0];
        return [{ affectedRows: 1 }, []];
      }
      if (sql.includes('DELETE FROM live_transcripts')) return [{ affectedRows: 1 }, []];
      if (sql.includes('INSERT INTO audit_log')) {
        audits.push(params);
        return [{ affectedRows: 1 }, []];
      }
      throw new Error(`unexpected statement: ${sql}`);
    },
  };
  const pool = {
    async execute(sql) {
      if (sql.includes('FROM sessions s JOIN users u')) return [[user], []];
      throw new Error(`unexpected query: ${sql}`);
    },
    async query(sql) {
      if (sql.includes('FROM live_transcripts')) {
        return [[{
          id: transcript.id,
          title: transcript.title,
          status: transcript.status,
          is_enabled: transcript.is_enabled,
          started_at: '2027-01-01T10:40:00Z',
          ended_at: '2027-01-01T11:00:00Z',
        }], []];
      }
      throw new Error(`unexpected query: ${sql}`);
    },
    async getConnection() {
      return connection;
    },
  };
  const app = express();
  app.use(express.json());
  app.use('/api/admin', createAdminRouter({
    pool,
    config: { publicUrl: 'https://news.example.ir', nodeEnv: 'test', trustProxy: false, push: {} },
    uploadRoot: '/tmp/pnunews-live-transcripts-test',
  }));

  await withServer(app, async (base) => {
    const headers = { cookie: 'pnu_session=test-token', 'content-type': 'application/json' };
    const listResponse = await fetch(`${base}/api/admin/live-transcripts`, { headers });
    assert.equal(listResponse.status, 200);
    const list = await listResponse.json();
    assert.equal(list.items[0].enabled, true);

    const hideResponse = await fetch(`${base}/api/admin/live-transcripts/42`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ enabled: false }),
    });
    assert.equal(hideResponse.status, 200);
    assert.equal((await hideResponse.json()).enabled, false);
    assert.equal(transcript.is_enabled, 0);

    const deleteResponse = await fetch(`${base}/api/admin/live-transcripts/42`, { method: 'DELETE', headers });
    assert.equal(deleteResponse.status, 200);
    assert.ok(statements.some((sql) => sql.includes('DELETE FROM live_transcripts')));
    assert.deepEqual(audits.map((entry) => entry[1]), ['live_transcript.disable', 'live_transcript.delete']);
    assert.doesNotMatch(JSON.stringify(audits), /متن برنامه/);

    user.role = 'city_admin';
    const restrictedResponse = await fetch(`${base}/api/admin/live-transcripts`, { headers });
    assert.equal(restrictedResponse.status, 403);

    user.role = 'super_admin';
    transcript.status = 'recording';
    const deleteCount = statements.filter((sql) => sql.includes('DELETE FROM live_transcripts')).length;
    const activeResponse = await fetch(`${base}/api/admin/live-transcripts/42`, { method: 'DELETE', headers });
    assert.equal(activeResponse.status, 409);
    assert.equal(statements.filter((sql) => sql.includes('DELETE FROM live_transcripts')).length, deleteCount);
  });
});

test('only super admins can upload Persian audio for transcription and download a stats-prefixed text file', async () => {
  const uploadRoot = await mkdtemp(path.join(os.tmpdir(), 'pnunews-audio-transcription-'));
  const user = {
    id: 7,
    username: 'admin',
    role: 'super_admin',
    region_id: 1,
    is_active: 1,
    must_change_password: 0,
    remember: 0,
  };
  let transcriptionCalls = 0;
  let remoteFetches = 0;
  let releaseFirstTranscription;
  const firstTranscriptionGate = new Promise((resolve) => { releaseFirstTranscription = resolve; });
  const pool = {
    async execute(sql) {
      if (sql.includes('FROM sessions s JOIN users u')) return [[user], []];
      throw new Error(`unexpected query: ${sql}`);
    },
  };
  const app = express();
  app.use(express.json());
  app.use('/api/admin', createAdminRouter({
    pool,
    config: { publicUrl: 'https://news.example.ir', nodeEnv: 'test', trustProxy: false, push: {} },
    uploadRoot,
    clock: () => Date.UTC(2027, 0, 1),
    fetchImpl: async (url) => {
      remoteFetches += 1;
      assert.equal(url.href, 'https://audio.example/voice.wav');
      return new Response('audio bytes', {
        headers: { 'content-type': 'audio/wav', 'content-length': '11' },
      });
    },
    audioUrlResolver: async (hostname) => hostname === 'audio.example',
    audioTranscriber: async ({ filePath, extension }) => {
      transcriptionCalls += 1;
      if (transcriptionCalls === 1) await firstTranscriptionGate;
      assert.equal(extension, 'wav');
      assert.equal(await readFile(filePath, 'utf8'), 'audio bytes');
      return 'سلام دنیا\nروز خوب';
    },
  }));
  try {
    await withServer(app, async (base) => {
      const headers = { cookie: 'pnu_session=test-token' };
      const waitForJob = async (jobId) => {
        for (let attempt = 0; attempt < 100; attempt += 1) {
          const poll = await fetch(`${base}/api/admin/transcribe/${jobId}`, { headers });
          assert.equal(poll.status, 200);
          const job = await poll.json();
          if (job.status !== 'processing') return job;
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
        throw new Error('transcription job did not finish in time');
      };
      const body = new FormData();
      body.append('audio', new Blob(['audio bytes'], { type: 'audio/wav' }), 'voice.wav');
      body.append('duration_seconds', '12.5');
      const response = await fetch(`${base}/api/admin/transcribe`, { method: 'POST', headers, body });
      assert.equal(response.status, 202);
      const started = await response.json();
      assert.equal(started.status, 'processing');
      for (let attempt = 0; transcriptionCalls === 0 && attempt < 100; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      assert.equal(transcriptionCalls, 1);
      const activePoll = await fetch(`${base}/api/admin/transcribe/${started.jobId}`, { headers });
      assert.equal((await activePoll.json()).status, 'processing');
      const busyRemote = await fetch(`${base}/api/admin/transcribe-url`, {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({ url: 'https://audio.example/voice.wav' }),
      });
      assert.equal(busyRemote.status, 429);
      releaseFirstTranscription();
      const job = await waitForJob(started.jobId);
      assert.equal(job.status, 'completed');
      const result = job.result;
      assert.equal(result.stats.words, 4);
      assert.equal(result.stats.characters, 17);
      assert.equal(result.stats.sizeBytes, 11);
      assert.equal(result.stats.durationSeconds, 12.5);
      assert.match(result.text, /تعداد واژه‌ها: ۴/);
      assert.ok(result.text.indexOf('تعداد واژه‌ها') < result.text.indexOf('متن استخراج‌شده:'));
      assert.match(result.text, /سلام دنیا\nروز خوب$/);
      assert.equal(result.filename, 'voice-transcript.txt');
      assert.equal(transcriptionCalls, 1);
      assert.deepEqual(await readdir(path.join(uploadRoot, '.tmp')), []);

      const remoteResponse = await fetch(`${base}/api/admin/transcribe-url`, {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({ url: 'https://audio.example/voice.wav' }),
      });
      assert.equal(remoteResponse.status, 202);
      const remoteStarted = await remoteResponse.json();
      assert.equal(remoteStarted.status, 'processing');
      const remoteJob = await waitForJob(remoteStarted.jobId);
      assert.equal(remoteJob.status, 'completed');
      const remoteResult = remoteJob.result;
      assert.equal(remoteResult.stats.durationSeconds, null);
      assert.equal(remoteResult.stats.sizeBytes, 11);
      assert.equal(remoteResult.sourceFilename, 'voice.wav');
      assert.equal(remoteFetches, 1);
      assert.equal(transcriptionCalls, 2);
      assert.deepEqual(await readdir(path.join(uploadRoot, '.tmp')), []);

      const privateHost = await fetch(`${base}/api/admin/transcribe-url`, {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({ url: 'https://127.0.0.1/private.wav' }),
      });
      assert.equal(privateHost.status, 202);
      const privateJob = await waitForJob((await privateHost.json()).jobId);
      assert.equal(privateJob.status, 'failed');
      assert.match(privateJob.error, /میزبان عمومی/);
      assert.equal(remoteFetches, 1);
      assert.equal(transcriptionCalls, 2);
      assert.deepEqual(await readdir(path.join(uploadRoot, '.tmp')), []);

      user.role = 'city_admin';
      const restricted = new FormData();
      restricted.append('audio', new Blob(['audio bytes'], { type: 'audio/wav' }), 'voice.wav');
      const denied = await fetch(`${base}/api/admin/transcribe`, { method: 'POST', headers, body: restricted });
      assert.equal(denied.status, 403);
      assert.equal(transcriptionCalls, 2);
    });
  } finally {
    await rm(uploadRoot, { recursive: true, force: true });
  }
});
