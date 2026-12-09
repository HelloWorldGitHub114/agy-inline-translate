/**
 * 路径解析与原子文件读写工具。
 *
 * 设计缘由：
 * - 优先使用 Antigravity 宿主注入的 PLUGIN_DATA 目录；脱离宿主运行（如测试或本地便携调试）时
 *   回退到插件目录内的 data/ 子目录，不向用户系统盘随意散落数据。
 * - 所有持久化 JSON 均采用同目录临时文件 + rename 原子替换，避免进程重启写坏配置。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const LIB_DIR = dirname(fileURLToPath(import.meta.url));
export const PLUGIN_ROOT = resolve(LIB_DIR, '..');

export function ensureDir(dirPath) {
  if (!existsSync(dirPath)) {
    mkdirSync(dirPath, { recursive: true });
  }
}

export function getDataPaths(env = process.env) {
  const dataDir = String(env.AGY_INLINE_TRANSLATE_DATA_DIR || env.PLUGIN_DATA || '').trim()
    || join(PLUGIN_ROOT, 'data');
  return {
    dataDir,
    configPath: join(dataDir, 'config.json'),
    cachePath: join(dataDir, 'translation-cache.json'),
    titleStatePath: join(dataDir, 'title-sync-state.json'),
    logsPath: join(dataDir, 'translation-logs.json'),
  };
}

export function readJsonSafe(filePath, fallback = null) {
  try {
    if (!existsSync(filePath)) return fallback;
    const text = readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '').trim();
    if (!text) return fallback;
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

export function writeJsonAtomic(filePath, value) {
  ensureDir(dirname(filePath));
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  const payload = `${JSON.stringify(value, null, 2)}\n`;
  writeFileSync(tmpPath, payload, 'utf8');
  try {
    renameSync(tmpPath, filePath);
  } catch (err) {
    try { unlinkSync(tmpPath); } catch {}
    throw err;
  }
}

/**
 * 检测本机是否同时安装了特定兄弟插件（用于给出防重复提示与 CDP 快捷指引）。
 */
export function detectSiblingPlugins(env = process.env) {
  const home = String(env.USERPROFILE || env.HOME || '').trim() || homedir();
  const pluginsRoot = join(home, '.gemini', 'config', 'plugins');
  const hasPlugin = (dirName) => {
    const manifestPath = join(pluginsRoot, dirName, 'plugin.json');
    if (!existsSync(manifestPath)) return false;
    const manifest = readJsonSafe(manifestPath, null);
    return Boolean(manifest && !manifest.disabled);
  };
  return {
    hasSmartTitle: hasPlugin('agy-smart-title'),
    hasCdpKeeper: hasPlugin('agy-cdp-keeper'),
  };
}

/**
 * 推导 Antigravity Desktop 的 DevToolsActivePort 候选路径（跨 Windows/macOS/Linux）。
 */
export function getDevToolsActivePortCandidates(env = process.env) {
  const out = [];
  const custom = String(env.AGY_DEVTOOLS_PORT_FILE || '').trim();
  if (custom) out.push(custom);

  if (process.platform === 'win32') {
    const appData = String(env.APPDATA || '').trim();
    const localAppData = String(env.LOCALAPPDATA || '').trim();
    if (appData) out.push(join(appData, 'Antigravity', 'DevToolsActivePort'));
    if (localAppData) out.push(join(localAppData, 'Antigravity', 'DevToolsActivePort'));
  } else if (process.platform === 'darwin') {
    const home = String(env.HOME || '').trim() || homedir();
    out.push(join(home, 'Library', 'Application Support', 'Antigravity', 'DevToolsActivePort'));
  } else {
    const home = String(env.HOME || '').trim() || homedir();
    const xdg = String(env.XDG_CONFIG_HOME || '').trim() || join(home, '.config');
    out.push(join(xdg, 'Antigravity', 'DevToolsActivePort'));
  }
  return [...new Set(out)];
}
