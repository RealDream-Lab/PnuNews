import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const script = readFileSync(`${root}scripts/make-deploy-branch.sh`, 'utf8');
const asrUpdateScript = readFileSync(`${root}scripts/update-asr-and-deploy.sh`, 'utf8');

test('make-deploy-branch.sh accepts --yes / -y to answer the push question itself, and still asks otherwise', () => {
  assert.doesNotThrow(() => execFileSync('bash', ['-n', 'scripts/make-deploy-branch.sh'], { cwd: root }));
  assert.match(script, /--yes\|-y\) assume_yes=true ;;/);
  assert.match(script, /--prepare-only\) prepare_only=true ;;/);
  assert.match(script, /if \[\[ "\$assume_yes" == true \]\]; then\s+answer=y/);
  assert.match(script, /IFS= read -r answer/, 'without --yes the question is still asked');
  assert.match(script, /LIVE_TRANSCRIBER_BINARY/);
  assert.match(script, /rust:1\.88-slim cargo build --locked --release/);
  const help = execFileSync('bash', ['scripts/make-deploy-branch.sh', '--help'], { cwd: root, encoding: 'utf8' });
  assert.match(help, /\[--yes\]/);
});

test('an unknown option is refused before anything is done', () => {
  assert.throws(() => execFileSync('bash', ['scripts/make-deploy-branch.sh', '--nope'], { cwd: root, stdio: 'pipe' }), (error) => error.status === 2);
});

test('ASR updater validates its CLI and only allows Fedora x86_64', () => {
  assert.doesNotThrow(() => execFileSync('bash', ['-n', 'scripts/update-asr-and-deploy.sh'], { cwd: root }));
  const help = execFileSync('bash', ['scripts/update-asr-and-deploy.sh', '--help'], { cwd: root, encoding: 'utf8' });
  assert.match(help, /\[--yes\]/);
  assert.throws(
    () => execFileSync('bash', ['scripts/update-asr-and-deploy.sh', '--nope'], { cwd: root, stdio: 'pipe' }),
    (error) => error.status === 2,
  );
  assert.match(asrUpdateScript, /\/etc\/fedora-release/);
  assert.match(asrUpdateScript, /uname -m/);
});

test('Persian model metadata matches the tracked model artifact', () => {
  const metadata = JSON.parse(readFileSync(`${root}models/tinyasr/fa.tzf.metadata.json`, 'utf8'));
  const model = readFileSync(`${root}models/tinyasr/fa.tzf`);
  const sha256 = createHash('sha256').update(model).digest('hex');
  assert.equal(metadata.model_sha256, sha256);
  assert.equal(metadata.file, 'models/fa.tzf.gz');
});

test('ASR updater refuses unsupported hosts before changing files', () => {
  if (process.platform === 'linux' && existsSync('/etc/fedora-release')) return;
  const result = spawnSync('bash', ['scripts/update-asr-and-deploy.sh'], {
    cwd: root,
    encoding: 'utf8',
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Fedora/);
});
