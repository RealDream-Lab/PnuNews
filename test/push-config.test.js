import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { loadConfig, loadPushConfig } from '../src/config.js';

// A real pair from the generator script, so the test also proves the script and the validation agree.
const generated = Object.fromEntries(execFileSync(process.execPath, ['scripts/generate-vapid-keys.js'], { cwd: new URL('..', import.meta.url).pathname, encoding: 'utf8' })
  .split('\n').filter((line) => /^VAPID_/.test(line)).map((line) => line.split(/=(.*)/s).slice(0, 2)));

test('the key generator prints a valid pair and a subject', () => {
  assert.equal(Buffer.from(generated.VAPID_PUBLIC_KEY, 'base64url').length, 65);
  assert.equal(Buffer.from(generated.VAPID_PRIVATE_KEY, 'base64url').length, 32);
  assert.match(generated.VAPID_SUBJECT, /^mailto:/);
  const config = loadPushConfig(generated);
  assert.equal(config.publicKey, generated.VAPID_PUBLIC_KEY);
  assert.equal(config.proxy, '');
});

test('without keys push is simply unavailable; the start is not blocked', () => {
  assert.deepEqual({ ...loadPushConfig({}) }, { publicKey: '', privateKey: '', subject: '', proxy: '' });
  assert.equal(loadPushConfig({ VAPID_PUBLIC_KEY: 'CHANGE_ME', VAPID_PRIVATE_KEY: 'CHANGE_ME' }).publicKey, '');
});

test('a half-set or malformed configuration stops the start with a clear message', () => {
  assert.throws(() => loadPushConfig({ VAPID_PUBLIC_KEY: generated.VAPID_PUBLIC_KEY }), /هر دو متغیر/);
  assert.throws(() => loadPushConfig({ VAPID_PRIVATE_KEY: generated.VAPID_PRIVATE_KEY }), /هر دو متغیر/);
  assert.throws(() => loadPushConfig({ ...generated, VAPID_PUBLIC_KEY: 'short' }), /VAPID_PUBLIC_KEY/);
  assert.throws(() => loadPushConfig({ ...generated, VAPID_PRIVATE_KEY: 'short' }), /VAPID_PRIVATE_KEY/);
  assert.throws(() => loadPushConfig({ ...generated, VAPID_SUBJECT: 'webmaster@pnu.ac.ir' }), /VAPID_SUBJECT/);
  assert.throws(() => loadPushConfig({ ...generated, VAPID_SUBJECT: 'http://insecure.example' }), /VAPID_SUBJECT/);
  assert.throws(() => loadPushConfig({ ...generated, PUSH_PROXY: 'socks5://x' }), /PUSH_PROXY/);
  assert.equal(loadPushConfig({ ...generated, VAPID_SUBJECT: 'https://news.pnu.ac.ir/contact', PUSH_PROXY: 'http://127.0.0.1:8118' }).proxy, 'http://127.0.0.1:8118');
});

test('loadConfig carries the push block (empty when not configured)', () => {
  const env = {
    PORT: '3010', NODE_ENV: 'development', PUBLIC_URL: 'http://localhost:3010', DB_HOST: 'db', DB_PORT: '3306', DB_NAME: 'n', DB_USER: 'u', DB_PASSWORD: 'p',
    APP_SECRET: 'a'.repeat(63) + 'b', UPLOAD_DIR: '/tmp/u',
  };
  assert.equal(loadConfig(env).push.publicKey, '');
  assert.equal(loadConfig({ ...env, ...generated }).push.publicKey, generated.VAPID_PUBLIC_KEY);
});
