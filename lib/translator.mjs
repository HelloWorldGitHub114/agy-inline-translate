/**
 * 统一翻译调度服务：缓存命中、并发去重、占位符保护、失败退避、双通道分流与诊断日志。
 */
import { makeCacheKey } from './cache.mjs';
import { checkChannelReadiness, resolveChannelRuntime } from './config.mjs';
import { translateBatchWithProvider } from './providers.mjs';
import {
  isStaticUiLabel,
  needsTranslation,
  protectTechnicalTokens,
  restoreTechnicalTokens,
} from './text-guard.mjs';

const FAIL_BACKOFF_MS = 60_000;
const MAX_BATCH_ITEMS_TRANSLATOR = 12;
const MAX_BATCH_CHARS_TRANSLATOR = 3200;
const MAX_BATCH_ITEMS_LLM = 10;
const MAX_BATCH_CHARS_LLM = 4500;

export class TranslatorService {
  constructor({ getConfig, cache, logs, providerImpl = translateBatchWithProvider } = {}) {
    this.getConfig = getConfig;
    this.cache = cache;
    this.logs = logs;
    this.providerImpl = providerImpl;
    this.inFlight = new Map();
    this.failBackoff = new Map();
  }

  clearBackoff() {
    this.failBackoff.clear();
  }

  selectChannel(kind) {
    switch (kind) {
      case 'title':
        return 'title';
      case 'step_plan':
        return 'stepPlan';
      case 'focus':
        return 'focus';
      case 'thought':
      case 'tool_title':
      case 'subagent':
        return 'thought';
      case 'swarm':
        return 'swarm';
      default:
        return 'primary';
    }
  }

  /**
   * 批量翻译文本条目。
   * @param {{ module?: string, kind?: string, items: Array<{id: string, text: string}>, force?: boolean }} req
   * @returns {Promise<{ translations: Record<string, string>, cacheHits: number, provider: string, model: string, error?: string }>}
   */
  async translateBatch({ module = 'desktop', kind = 'general', items = [], force = false } = {}) {
    const startedAt = Date.now();
    const config = this.getConfig();
    const targetLang = config.targetLang || 'zh-Hans';
    const channelName = this.selectChannel(kind);
    const runtime = resolveChannelRuntime(config, channelName);
    const readiness = checkChannelReadiness(runtime);

    const translations = {};
    const validItems = [];
    for (const rawItem of items) {
      const id = String(rawItem?.id || '').trim();
      const text = String(rawItem?.text || '').trim();
      if (!id || !text) continue;
      if (!force && (!needsTranslation(text, targetLang) || isStaticUiLabel(text))) continue;
      validItems.push({ id, text });
    }

    if (validItems.length === 0) {
      return { translations, cacheHits: 0, provider: runtime.provider, model: runtime.model };
    }

    if (!readiness.ready) {
      return {
        translations,
        cacheHits: 0,
        provider: runtime.provider,
        model: runtime.model,
        error: readiness.reason,
      };
    }

    const providerKey = `${runtime.provider}:${runtime.model || 'default'}`;
    let cacheHits = 0;
    const toFetch = [];
    const waitList = [];
    const now = Date.now();

    for (const it of validItems) {
      const ck = makeCacheKey({ targetLang, kind, providerKey, text: it.text });

      // 1. 持久化缓存命中
      if (!force) {
        const cached = this.cache.get(ck);
        if (cached) {
          translations[it.id] = cached;
          cacheHits += 1;
          continue;
        }
      }

      // 3. 相同文本并发去重
      if (!force && this.inFlight.has(ck)) {
        waitList.push({ id: it.id, promise: this.inFlight.get(ck) });
        continue;
      }

      // 4. 失败退避期跳过
      if (!force && (this.failBackoff.get(ck) || 0) > now) {
        continue;
      }

      const { masked, tokens } = protectTechnicalTokens(it.text);
      toFetch.push({ id: it.id, text: it.text, masked, tokens, ck });
    }

    let sampleSrc = validItems[0]?.text || '';
    let sampleDst = '';
    let errorMsg = '';

    if (toFetch.length > 0) {
      const maxItems = runtime.group === 'llm' ? MAX_BATCH_ITEMS_LLM : MAX_BATCH_ITEMS_TRANSLATOR;
      const maxChars = runtime.group === 'llm' ? MAX_BATCH_CHARS_LLM : MAX_BATCH_CHARS_TRANSLATOR;

      // 切分为合理批次，防止单次请求体积过大
      const chunks = [];
      let cur = [];
      let curChars = 0;
      for (const entry of toFetch) {
        if (cur.length >= maxItems || (cur.length > 0 && curChars + entry.masked.length > maxChars)) {
          chunks.push(cur);
          cur = [];
          curChars = 0;
        }
        cur.push(entry);
        curChars += entry.masked.length;
      }
      if (cur.length > 0) chunks.push(cur);

      for (const chunk of chunks) {
        // 为本批次每个 key 注册 inFlight Promise，合并并发请求
        const resolvers = new Map();
        for (const entry of chunk) {
          let resFn;
          const p = new Promise((resolve) => { resFn = resolve; });
          this.inFlight.set(entry.ck, p);
          resolvers.set(entry.ck, resFn);
        }

        try {
          const rawMap = await this.providerImpl(chunk, { targetLang, kind, runtime });
          for (const entry of chunk) {
            const rawTr = rawMap?.[entry.id];
            if (typeof rawTr === 'string' && rawTr.trim()) {
              const restored = restoreTechnicalTokens(rawTr.trim(), entry.tokens);
              translations[entry.id] = restored;
              this.cache.set(entry.ck, restored);
              this.failBackoff.delete(entry.ck);
              if (!sampleDst) {
                sampleSrc = entry.text;
                sampleDst = restored;
              }
              resolvers.get(entry.ck)?.(restored);
            } else {
              this.failBackoff.set(entry.ck, Date.now() + FAIL_BACKOFF_MS);
              resolvers.get(entry.ck)?.(null);
            }
          }
        } catch (err) {
          errorMsg = err?.message || String(err);
          for (const entry of chunk) {
            this.failBackoff.set(entry.ck, Date.now() + FAIL_BACKOFF_MS);
            resolvers.get(entry.ck)?.(null);
          }
        } finally {
          for (const entry of chunk) {
            this.inFlight.delete(entry.ck);
          }
        }
      }
    }

    // 等待并发合并的条目完成
    if (waitList.length > 0) {
      const results = await Promise.all(waitList.map((w) => w.promise));
      for (let i = 0; i < waitList.length; i += 1) {
        if (results[i]) {
          translations[waitList[i].id] = results[i];
          cacheHits += 1;
        }
      }
    }

    const translatedCount = Object.keys(translations).length;
    if (!sampleDst && translatedCount > 0) {
      const firstId = Object.keys(translations)[0];
      sampleSrc = validItems.find((x) => x.id === firstId)?.text || sampleSrc;
      sampleDst = translations[firstId];
    }

    // 仅在实际发起远端请求或发生错误，或显式强制测试时记日志，避免纯缓存刷屏
    if (toFetch.length > 0 || errorMsg || force) {
      this.logs.append({
        module,
        kind,
        provider: runtime.provider,
        model: runtime.model,
        status: errorMsg && translatedCount === 0 ? 'error' : (toFetch.length === 0 ? 'cache' : 'ok'),
        latencyMs: Date.now() - startedAt,
        requested: validItems.length,
        translated: translatedCount,
        cacheHits,
        sampleSrc,
        sampleDst,
        error: errorMsg,
      });
    }

    return {
      translations,
      cacheHits,
      provider: runtime.provider,
      model: runtime.model,
      error: errorMsg || undefined,
    };
  }

  /**
   * 面板内的“测试连接”功能：强制发一条真实的英文技术短句验证翻译接口连通性。
   */
  async testChannel(channelName = 'primary', customRuntime = null) {
    const startedAt = Date.now();
    const config = this.getConfig();
    const targetLang = config.targetLang || 'zh-Hans';
    const runtime = customRuntime || resolveChannelRuntime(config, channelName);
    const readiness = checkChannelReadiness(runtime);
    if (!readiness.ready) {
      return { ok: false, latencyMs: 0, message: readiness.reason, sampleDst: '' };
    }

    const sampleMap = {
      title: 'Fixing WebSocket reconnection and cache flush timing',
      stepPlan: 'Analyze workspace files and run unit tests',
      focus: 'Searching local configuration files',
      thought: 'Inspecting `lib/config.mjs` to verify API key origin isolation before saving settings.',
      swarm: 'Coordinating worker review for the updated translation bridge',
      primary: 'Analyzing workspace files and running unit tests',
    };
    const kindMap = {
      title: 'title',
      stepPlan: 'step_plan',
      focus: 'focus',
      thought: 'thought',
      swarm: 'swarm',
      primary: 'step_plan',
    };
    const sampleText = sampleMap[channelName] || sampleMap.primary;
    const sampleKind = kindMap[channelName] || 'step_plan';
    const { masked, tokens } = protectTechnicalTokens(sampleText);

    try {
      const map = await this.providerImpl([{ id: 'test', text: sampleText, masked, tokens }], {
        targetLang,
        kind: sampleKind,
        runtime,
      });
      const raw = map?.test;
      if (!raw) throw new Error('接口返回了空译文');
      const restored = restoreTechnicalTokens(raw.trim(), tokens);
      const latencyMs = Date.now() - startedAt;
      this.logs.append({
        module: `test.${channelName}`,
        kind: sampleKind,
        provider: runtime.provider,
        model: runtime.model,
        status: 'ok',
        latencyMs,
        requested: 1,
        translated: 1,
        cacheHits: 0,
        sampleSrc: sampleText,
        sampleDst: restored,
      });
      return { ok: true, latencyMs, sampleSrc: sampleText, sampleDst: restored, message: '连接正常' };
    } catch (err) {
      const latencyMs = Date.now() - startedAt;
      const msg = err?.message || String(err);
      this.logs.append({
        module: `test.${channelName}`,
        kind: sampleKind,
        provider: runtime.provider,
        model: runtime.model,
        status: 'error',
        latencyMs,
        requested: 1,
        translated: 0,
        cacheHits: 0,
        sampleSrc: sampleText,
        error: msg,
      });
      return { ok: false, latencyMs, sampleDst: '', message: msg };
    }
  }
}
