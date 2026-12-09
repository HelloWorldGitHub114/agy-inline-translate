/**
 * 思考过程折叠态后台预翻译服务。
 *
 * 设计缘由：
 * - Antigravity 桌面端在思考块折叠时不会把正文挂载到 DOM 中；为了实现“不展开也在后台提前翻译，
 *   一点开立刻 0 延迟看到中文”，本服务轻量跟踪当前正在查看的会话 transcript.jsonl；
 * - 采用按文件字节偏移量增量读取（首次仅扫描末尾最近 256KB），不拖慢磁盘、不扫描无关历史会话；
 * - 译文直接写入与前端共享的 TranslationCache，点开思考块时 1ms 命中缓存，且不修改原 transcript。
 */
import { closeSync, existsSync, openSync, readSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { needsTranslation } from './text-guard.mjs';

const INITIAL_TAIL_BYTES = 256 * 1024;
const POLL_INTERVAL_MS = 2500;
const MAX_PARAGRAPHS_PER_TICK = 16;
const UUID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

export function extractConversationIdFromUrl(rawUrl) {
  const m = String(rawUrl || '').match(/\/c\/([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})/i);
  return m ? m[1] : '';
}

function getBrainRootDirs(env = process.env) {
  const dirs = [];
  const custom = String(env.AGY_APP_DATA_DIR || '').trim();
  if (custom) dirs.push(join(custom, 'brain'));
  const home = String(env.USERPROFILE || env.HOME || '').trim() || homedir();
  dirs.push(join(home, '.gemini', 'antigravity', 'brain'));
  return [...new Set(dirs)];
}

/**
 * 将 transcript.jsonl 中的 Markdown 思考正文切分为与前端 DOM <p>/<li> 对齐的纯文本段落。
 */
export function splitThinkingParagraphs(thinkingRaw) {
  const text = String(thinkingRaw || '').replace(/\r\n/g, '\n').trim();
  if (!text) return [];
  // 跳过围栏代码块，避免把代码示例发去翻译
  const withoutFences = text.replace(/```[\s\S]*?```/g, '\n\n');
  const blocks = withoutFences.split(/\n{2,}/);
  const out = [];
  for (const blk of blocks) {
    const trimmed = blk.trim();
    if (!trimmed) continue;
    // 列表块拆成单条，与前端 li 文本节点一致
    const lines = trimmed.split('\n').map((l) => l.trim()).filter(Boolean);
    const allList = lines.length > 1 && lines.every((l) => /^(?:[-*+]|\d+\.)\s+/.test(l));
    if (allList) {
      for (const line of lines) {
        const clean = line.replace(/^(?:[-*+]|\d+\.)\s+/, '').replace(/\*\*(.+?)\*\*/g, '$1').trim();
        if (clean) out.push(clean);
      }
    } else {
      const clean = trimmed
        .replace(/^#{1,6}\s+/, '')
        .replace(/^>\s?/, '')
        .replace(/\*\*(.+?)\*\*/g, '$1')
        .replace(/\n+/g, ' ')
        .trim();
      if (clean) out.push(clean);
    }
  }
  return out;
}

export class ThoughtPretranslateService {
  constructor({ getConfig, translator, env = process.env } = {}) {
    this.getConfig = getConfig;
    this.translator = translator;
    this.env = env;
    this.activeConversationId = '';
    this.offsets = new Map(); // filePath -> byteOffset
    this.timer = null;
    this.running = false;
  }

  setActiveConversation(conversationId) {
    const clean = String(conversationId || '').trim();
    if (!clean || !UUID_RE.test(clean)) return;
    if (this.activeConversationId !== clean) {
      this.activeConversationId = clean;
      this.tick().catch(() => {});
    }
  }

  resolveTranscriptPath(conversationId) {
    if (!conversationId || !UUID_RE.test(conversationId)) return '';
    for (const root of getBrainRootDirs(this.env)) {
      const p = join(root, conversationId, '.system_generated', 'logs', 'transcript.jsonl');
      if (existsSync(p)) return p;
    }
    return '';
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => {
      this.tick().catch(() => {});
    }, POLL_INTERVAL_MS);
    if (typeof this.timer.unref === 'function') this.timer.unref();
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  readIncrementalLines(filePath) {
    let size = 0;
    try {
      size = statSync(filePath).size;
    } catch {
      return [];
    }
    if (size <= 0) return [];

    let prev = this.offsets.get(filePath);
    if (prev === undefined || prev > size) {
      prev = Math.max(0, size - INITIAL_TAIL_BYTES);
    }
    if (prev >= size) return [];

    const readLen = size - prev;
    const buf = Buffer.alloc(readLen);
    let fd;
    try {
      fd = openSync(filePath, 'r');
      const bytesRead = readSync(fd, buf, 0, readLen, prev);
      const chunk = buf.subarray(0, bytesRead).toString('utf8');
      const lastNewline = chunk.lastIndexOf('\n');
      if (lastNewline < 0) return [];

      // 只推进到最后一个完整换行符，避免读到半截未落盘的 JSON 行
      const completeText = chunk.slice(0, lastNewline);
      const completeBytes = Buffer.byteLength(completeText, 'utf8') + 1;
      this.offsets.set(filePath, prev + completeBytes);

      const rawLines = completeText.split(/\r?\n/).filter(Boolean);
      // 首次从文件中间截断读取时丢弃第一行残片
      if (prev > 0 && !completeText.startsWith('{') && rawLines.length > 0) {
        rawLines.shift();
      }
      return rawLines;
    } catch {
      return [];
    } finally {
      if (fd !== undefined) {
        try { closeSync(fd); } catch {}
      }
    }
  }

  async tick() {
    if (this.running) return;
    const config = this.getConfig();
    if (!config?.toggles?.thought || !config?.toggles?.thoughtPretranslate) return;
    if (!this.activeConversationId) return;

    const transcriptPath = this.resolveTranscriptPath(this.activeConversationId);
    if (!transcriptPath) return;

    this.running = true;
    try {
      const lines = this.readIncrementalLines(transcriptPath);
      if (!lines.length) return;

      const paragraphs = [];
      const seen = new Set();
      for (const line of lines) {
        let obj;
        try {
          obj = JSON.parse(line);
        } catch {
          continue;
        }
        if (obj?.type !== 'PLANNER_RESPONSE' || typeof obj.thinking !== 'string' || !obj.thinking.trim()) {
          continue;
        }
        for (const p of splitThinkingParagraphs(obj.thinking)) {
          if (seen.has(p) || !needsTranslation(p, config.targetLang)) continue;
          seen.add(p);
          paragraphs.push(p);
        }
      }

      if (!paragraphs.length) return;

      // 优先预翻译最新段落，单轮限流防止大历史瞬间刷爆接口
      const slice = paragraphs.slice(-MAX_PARAGRAPHS_PER_TICK);
      const items = slice.map((text, idx) => ({ id: `pre_${idx}`, text }));
      await this.translator.translateBatch({
        module: 'thought.pretranslate',
        kind: 'thought',
        items,
      });
    } finally {
      this.running = false;
    }
  }
}
