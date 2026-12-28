import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const font = path.join(root, 'public/fonts/Vazirmatn-Bold.v1.woff2');
const output = path.join(root, 'public/icons');
const labels = ['۱', '۲', '۳', '۴', '۵', '۶', '۷', '۸', '۹', '۹+'];
const executable = spawnSync('magick', ['-version'], { stdio: 'ignore' }).status === 0 ? 'magick' : 'convert';

for (const [index, label] of labels.entries()) {
  const filename = index === 9 ? 'pnu-notification-count-9plus.v1.png' : `pnu-notification-count-${index + 1}.v1.png`;
  const destination = path.join(output, filename);
  const result = spawnSync(executable, [
    '-size', '96x96', 'xc:none',
    '-font', font,
    '-pointsize', index === 9 ? '48' : '76',
    '-fill', '#fff',
    '-gravity', 'center',
    '-annotate', '+0+0', label,
    `PNG32:${destination}`,
  ], { stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`Could not generate ${filename} with ${executable}`);
}

console.log(`Generated ${labels.length} transparent push badge images using ${path.relative(root, font)}.`);
