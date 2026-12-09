/**
 * 打包发布用自包含压缩包 dist/agy-inline-translate.tar.gz（供 GitHub Release 与 AGY Market 直接安装）。
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DIST_DIR = join(ROOT, 'dist');
const OUT_FILE = join(DIST_DIR, 'agy-inline-translate.tar.gz');

const PACK_ITEMS = [
  'plugin.json',
  'agy-market.json',
  'package.json',
  'LICENSE',
  'README.md',
  'README.en.md',
  'CHANGELOG.md',
  'assets',
  'lib',
  'sidecars',
];

mkdirSync(DIST_DIR, { recursive: true });
if (existsSync(OUT_FILE)) {
  rmSync(OUT_FILE, { force: true });
}

execFileSync('tar', ['-czf', OUT_FILE, ...PACK_ITEMS], {
  cwd: ROOT,
  stdio: 'inherit',
});

const listOut = execFileSync('tar', ['-tzf', OUT_FILE], { encoding: 'utf8' })
  .trim()
  .split(/\r?\n/)
  .filter(Boolean);

const bytes = readFileSync(OUT_FILE);
const sha256 = createHash('sha256').update(bytes).digest('hex');
const sizeKb = (statSync(OUT_FILE).size / 1024).toFixed(1);

console.log(`PACK_OK -> ${OUT_FILE}`);
console.log(`size: ${sizeKb} KB | files: ${listOut.length}`);
console.log(`sha256: ${sha256}`);
