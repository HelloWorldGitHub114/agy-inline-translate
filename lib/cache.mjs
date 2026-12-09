/**
 * 磁盘持久化 LRU 翻译缓存与诊断日志环形缓冲。
 *
 * 设计缘由：
 * - 相同原文在同一个 (targetLang, kind, providerGroup) 下命中缓存即 0 延迟返回，减少重复费用与闪烁。
 * - 写盘采用 1.5 秒去抖 + 原子重命名，高频流式翻译时不卡磁盘 I/O。
 * - 诊断日志只记录来源模块、接口/模型、耗时、缓存命中、错误与简短原文/译文样本，绝不记录密钥。
 */
import { createHash } from 'node:crypto';
import { readJsonSafe, writeJsonAtomic } from './paths.mjs';

const MAX_CACHE_ENTRIES = 3000;
const MAX_LOG_ENTRIES = 200;
const FLUSH_DEBOUNCE_MS = 1500;

export function makeCacheKey({ targetLang, kind, providerKey, text }) {
  const digest = createHash('sha256')
    .update(`${targetLang}|${kind}|${providerKey}|${text}`)
    .digest('hex')
    .slice(0, 24);
  return `${targetLang}:${kind}:${digest}`;
}

export class TranslationCache {
  constructor(filePath, { maxEntries = MAX_CACHE_ENTRIES } = {}) {
    this.filePath = filePath;
    this.maxEntries = maxEntries;
    this.map = new Map();
    this.flushTimer = null;
    this.dirty = false;
    this.load();
  }

  load() {
    const raw = readJsonSafe(this.filePath, null);
    if (!raw || !Array.isArray(raw.entries)) return;
    for (const item of raw.entries) {
      if (!item || typeof item.k !== 'string' || typeof item.v !== 'string') continue;
      this.map.set(item.k, { v: item.v, t: Number(item.t) || Date.now() });
    }
    this.prune();
  }

  get(key) {
    const entry = this.map.get(key);
    if (!entry) return null;
    // 刷新 LRU 顺序
    this.map.delete(key);
    entry.t = Date.now();
    this.map.set(key, entry);
    return entry.v;
  }

  set(key, translatedText) {
    if (!key || typeof translatedText !== 'string' || !translatedText.trim()) return;
    if (this.map.has(key)) this.map.delete(key);
    this.map.set(key, { v: translatedText, t: Date.now() });
    this.prune();
    this.scheduleFlush();
  }

  prune() {
    while (this.map.size > this.maxEntries) {
      const oldestKey = this.map.keys().next().value;
      if (oldestKey === undefined) break;
      this.map.delete(oldestKey);
    }
  }

  clear() {
    this.map.clear();
    this.dirty = true;
    this.flushSync();
  }

  size() {
    return this.map.size;
  }

  scheduleFlush() {
    this.dirty = true;
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this.flushSync();
    }, FLUSH_DEBOUNCE_MS);
    if (typeof this.flushTimer.unref === 'function') this.flushTimer.unref();
  }

  flushSync() {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (!this.dirty || !this.filePath) return;
    this.dirty = false;
    try {
      const entries = [];
      for (const [k, { v, t }] of this.map.entries()) {
        entries.push({ k, v, t });
      }
      writeJsonAtomic(this.filePath, { schemaVersion: 1, entries });
    } catch {
      // 忽略单次落盘异常，内存缓存仍正常生效
    }
  }
}

export class TranslationLogStore {
  constructor(filePath, { maxEntries = MAX_LOG_ENTRIES } = {}) {
    this.filePath = filePath;
    this.maxEntries = maxEntries;
    this.entries = [];
    this.flushTimer = null;
    this.dirty = false;
    this.load();
  }

  load() {
    const raw = readJsonSafe(this.filePath, null);
    if (Array.isArray(raw)) {
      this.entries = raw.slice(-this.maxEntries);
    }
  }

  append(record) {
    const entry = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      ts: new Date().toISOString(),
      module: String(record.module || 'unknown'),
      kind: String(record.kind || 'general'),
      provider: String(record.provider || ''),
      model: String(record.model || ''),
      status: String(record.status || 'ok'), // 'ok' | 'cache' | 'error'
      latencyMs: Math.max(0, Math.round(Number(record.latencyMs) || 0)),
      requested: Number(record.requested) || 0,
      translated: Number(record.translated) || 0,
      cacheHits: Number(record.cacheHits) || 0,
      sampleSrc: String(record.sampleSrc || '').slice(0, 120),
      sampleDst: String(record.sampleDst || '').slice(0, 120),
      error: String(record.error || '').slice(0, 260),
    };
    this.entries.push(entry);
    if (this.entries.length > this.maxEntries) {
      this.entries.splice(0, this.entries.length - this.maxEntries);
    }
    this.scheduleFlush();
    return entry;
  }

  list({ moduleFilter = '', statusFilter = '', limit = 80 } = {}) {
    let out = this.entries;
    if (moduleFilter) {
      out = out.filter((e) => e.module === moduleFilter || e.kind === moduleFilter);
    }
    if (statusFilter) {
      out = out.filter((e) => e.status === statusFilter);
    }
    return out.slice(-limit).reverse();
  }

  clear() {
    this.entries = [];
    this.dirty = true;
    this.flushSync();
  }

  scheduleFlush() {
    this.dirty = true;
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this.flushSync();
    }, FLUSH_DEBOUNCE_MS);
    if (typeof this.flushTimer.unref === 'function') this.flushTimer.unref();
  }

  flushSync() {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (!this.dirty || !this.filePath) return;
    this.dirty = false;
    try {
      writeJsonAtomic(this.filePath, this.entries);
    } catch {}
  }
}
