import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { TranslationCache, TranslationLogStore } from '../lib/cache.mjs';
import { createDefaultConfig, mergeConfigPatch } from '../lib/config.mjs';
import { parseLlmBatchResponse } from '../lib/providers.mjs';
import { TranslatorService } from '../lib/translator.mjs';

test('翻译服务支持缓存命中、思考分流、占位符还原与日志记录', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-tr-svc-'));
  try {
    let cfg = createDefaultConfig({ USERPROFILE: dir });
    cfg = mergeConfigPatch(cfg, {
      primary: { provider: 'bing' },
      channels: {
        thought: {
          provider: 'openai',
          baseUrl: 'http://127.0.0.1:11434/v1',
          model: 'qwen2.5:7b',
        },
        swarm: {
          provider: 'google',
        },
      },
    });

    const calls = [];
    const mockProvider = async (items, { kind, runtime }) => {
      calls.push({ kind, provider: runtime.provider, count: items.length });
      const out = {};
      for (const it of items) {
        out[it.id] = `[${runtime.provider}] ${it.masked.replace('Check', '检查')}`;
      }
      return out;
    };

    const cache = new TranslationCache(join(dir, 'cache.json'));
    const logs = new TranslationLogStore(join(dir, 'logs.json'));
    const svc = new TranslatorService({
      getConfig: () => cfg,
      cache,
      logs,
      providerImpl: mockProvider,
    });

    // 1. 步骤计划走主引擎 bing
    const r1 = await svc.translateBatch({
      module: 'desktop.step_plan',
      kind: 'step_plan',
      items: [{ id: 'a', text: 'Check `main.mjs` startup flow' }],
    });
    assert.equal(r1.provider, 'bing');
    assert.ok(r1.translations.a.includes('检查'));
    assert.ok(r1.translations.a.includes('`main.mjs`'));
    assert.equal(calls.length, 1);

    // 2. 再次翻译同文案直接命中缓存，不调用远端
    const r2 = await svc.translateBatch({
      module: 'desktop.step_plan',
      kind: 'step_plan',
      items: [{ id: 'b', text: 'Check `main.mjs` startup flow' }],
    });
    assert.equal(r2.cacheHits, 1);
    assert.equal(r2.translations.b, r1.translations.a);
    assert.equal(calls.length, 1);

    // 3. 思考过程自动分流至思考通道 openai
    const r3 = await svc.translateBatch({
      module: 'desktop.thought',
      kind: 'thought',
      items: [{ id: 't1', text: 'Check whether the cache flushes atomically.' }],
    });
    assert.equal(r3.provider, 'openai');
    assert.ok(r3.translations.t1.startsWith('[openai]'));
    assert.equal(calls.length, 2);

    // 4. 日志正确落盘记录
    const logItems = logs.list();
    assert.equal(logItems.length, 2);
    assert.equal(logItems[0].kind, 'thought');
    cache.flushSync();
    logs.flushSync();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('LLM JSON 响应解析兼容代码块围栏与单条纯文本', () => {
  const items = [{ id: 'p0', text: 'Hello' }, { id: 'p1', text: 'World' }];
  const fenced = '```json\n{"items":[{"id":"p0","t":"你好"},{"id":"p1","t":"世界"}]}\n```';
  const parsed = parseLlmBatchResponse(fenced, items);
  assert.deepEqual(parsed, { p0: '你好', p1: '世界' });

  const single = parseLlmBatchResponse('你好世界', [{ id: 'only', text: 'Hello world' }]);
  assert.deepEqual(single, { only: '你好世界' });
});
