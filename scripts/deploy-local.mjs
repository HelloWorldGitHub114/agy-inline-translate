/**
 * 本机实体目录干净部署脚本（兼容 Windows Sidecar 进程占用 CWD 场景，避免目录嵌套与旧文件残留）。
 */
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const HOME = process.env.USERPROFILE || process.env.HOME || homedir();
const DEST = join(HOME, '.gemini', 'config', 'plugins', 'agy-inline-translate');

const INCLUDE_FILES = [
  'plugin.json',
  'agy-market.json',
  'package.json',
  'LICENSE',
  'README.md',
  'README.en.md',
];

const INCLUDE_DIRS = ['assets', 'lib', 'sidecars'];

/**
 * 递归原地镜像同步目录：逐文件覆盖，并删除目标中源目录不存在的多余项（不强删正在被作 CWD 的目录本身）。
 */
function syncDirInPlace(srcDir, dstDir) {
  mkdirSync(dstDir, { recursive: true });
  const srcEntries = new Map(readdirSync(srcDir, { withFileTypes: true }).map((d) => [d.name, d]));
  const dstEntries = readdirSync(dstDir, { withFileTypes: true });

  for (const d of dstEntries) {
    if (!srcEntries.has(d.name)) {
      rmSync(join(dstDir, d.name), { recursive: true, force: true });
    }
  }

  for (const [name, entry] of srcEntries.entries()) {
    const srcPath = join(srcDir, name);
    const dstPath = join(dstDir, name);
    if (entry.isDirectory()) {
      syncDirInPlace(srcPath, dstPath);
    } else {
      copyFileSync(srcPath, dstPath);
    }
  }
}

mkdirSync(DEST, { recursive: true });

// 清理已移除的 skills 目录
const oldSkills = join(DEST, 'skills');
if (existsSync(oldSkills)) {
  rmSync(oldSkills, { recursive: true, force: true });
}

for (const f of INCLUDE_FILES) {
  copyFileSync(join(ROOT, f), join(DEST, f));
}
for (const dir of INCLUDE_DIRS) {
  syncDirInPlace(join(ROOT, dir), join(DEST, dir));
}

// 严格自检
const libEntries = readdirSync(join(DEST, 'lib'));
const sidecarEntries = readdirSync(join(DEST, 'sidecars'));
if (libEntries.includes('lib') || sidecarEntries.includes('sidecars')) {
  throw new Error('部署自检失败：检测到异常嵌套目录');
}

const injectedMtime = statSync(join(DEST, 'lib', 'injected-client.mjs')).mtime.toISOString();
const uiMtime = statSync(join(DEST, 'sidecars', 'inline_translate', 'ui.html')).mtime.toISOString();
console.log(`DEPLOY_OK -> ${DEST}`);
console.log(`lib (${libEntries.length}): ${libEntries.join(', ')}`);
console.log(`sidecars: ${sidecarEntries.join(', ')}`);
console.log(`injected-client.mjs: ${injectedMtime}`);
console.log(`ui.html: ${uiMtime}`);
