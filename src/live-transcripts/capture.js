import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { openRadioStream } from '../lib/nowplaying.js';

const EXTENSIONS_BY_TYPE = new Map([
  ['audio/aac', 'aac'],
  ['audio/aacp', 'aac'],
  ['audio/flac', 'flac'],
  ['audio/mpeg', 'mp3'],
  ['audio/mp3', 'mp3'],
  ['audio/ogg', 'ogg'],
  ['application/ogg', 'ogg'],
  ['audio/wav', 'wav'],
  ['audio/x-wav', 'wav'],
]);

function streamExtension(contentType, streamUrl) {
  const mime = String(contentType || '').split(';', 1)[0].trim().toLowerCase();
  const known = EXTENSIONS_BY_TYPE.get(mime);
  if (known) return known;
  if (mime && !mime.startsWith('audio/') && mime !== 'application/octet-stream') {
    throw new Error(`radio stream returned unsupported content type: ${mime}`);
  }
  const suffix = new URL(streamUrl).pathname.split('.').at(-1)?.toLowerCase();
  return ['aac', 'flac', 'mp3', 'ogg', 'wav'].includes(suffix) ? suffix : 'mp3';
}

function waitForExit(done, milliseconds) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), milliseconds);
    done.then(
      () => {
        clearTimeout(timer);
        resolve(true);
      },
      () => {
        clearTimeout(timer);
        resolve(true);
      },
    );
  });
}

export async function startLiveCapture({
  streamUrl,
  config,
  fetchImpl = fetch,
  resolvesPublic,
  workerPath,
  modelPath,
  vadPath,
  appendText,
  spawnImpl = spawn,
}) {
  const { response, controller } = await openRadioStream(streamUrl, {
    fetchImpl,
    publicUrl: config.publicUrl,
    resolvesPublic,
  });
  let extension;
  try {
    extension = streamExtension(response.headers.get('content-type'), streamUrl);
  } catch (error) {
    controller.abort();
    await response.body.cancel().catch(() => {});
    throw error;
  }

  const worker = spawnImpl(workerPath, [modelPath, vadPath, extension], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const source = Readable.fromWeb(response.body);
  const output = createInterface({ input: worker.stdout, crlfDelay: Infinity });
  let stopping = false;
  let failure = null;
  let stderr = '';
  let writeQueue = Promise.resolve();
  let resolveDone;
  let rejectDone;
  const done = new Promise((resolve, reject) => {
    resolveDone = resolve;
    rejectDone = reject;
  });

  const fail = (error) => {
    if (!failure) failure = error;
    if (stopping) return;
    stopping = true;
    controller.abort();
    source.destroy();
    worker.stdin.destroy();
    worker.kill('SIGTERM');
  };

  output.on('line', (raw) => {
    const line = raw.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim().slice(0, 4000);
    if (!line || failure) return;
    writeQueue = writeQueue.then(() => appendText(line)).catch(fail);
  });
  worker.stderr.on('data', (chunk) => {
    stderr = (stderr + chunk.toString('utf8')).slice(-4000);
  });
  source.once('end', () => {
    if (!stopping) fail(new Error('radio stream ended while AzuraCast still reports live'));
  });
  source.once('error', (error) => {
    if (!stopping) fail(error);
  });
  worker.stdin.once('error', (error) => {
    if (!stopping) fail(error);
  });
  worker.once('error', fail);
  worker.once('close', (code, signal) => {
    output.close();
    writeQueue.then(() => {
      if (failure) rejectDone(failure);
      else if (code !== 0) rejectDone(new Error(`TinyASR worker exited (${code ?? signal})${stderr ? `: ${stderr}` : ''}`));
      else resolveDone();
    }, rejectDone);
  });
  source.pipe(worker.stdin);

  const stop = async () => {
    if (!stopping) {
      stopping = true;
      controller.abort();
      source.destroy();
      if (!worker.stdin.destroyed) worker.stdin.end();
    }
    if (!await waitForExit(done, 8000)) worker.kill('SIGTERM');
    if (!await waitForExit(done, 3000)) worker.kill('SIGKILL');
    return done;
  };

  return { done, stop };
}
