import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { TranslationCache, TranslationLogStore } from '../lib/cache.mjs';
import { createDefaultConfig } from '../lib/config.mjs';
import {
  ThoughtPretranslateService,
  extractConversationIdFromUrl,
  splitThinkingParagraphs,
} from '../lib/thought-pretranslate.mjs';
import { TranslatorService } from '../lib/translator.mjs';

test('URL 会话 ID 提取与思考段落切分准确', () => {
  const cid = extractConversationIdFromUrl('https://127.0.0.1:2322/c/f5c7fc02-3ebd-47e8-9409-babb690b625b?project=demo');
  assert.equal(cid, 'f5c7fc02-3ebd-47e8-9409-babb690b625b');

  const paras = splitThinkingParagraphs('First paragraph about **caching**.\n\n```js\nconst a = 1;\n```\n\n- Step one check\n- Step two verify');
  assert.deepEqual(paras, ['First paragraph about caching.', 'Step one check', 'Step two verify']);
});

test('思考折叠态后台预翻译自动增量读取并写入共享缓存', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-tr-pre-'));
  const cid = '11111111-2222-3333-4444-555555555555';
  const logsDir = join(dir, 'brain', cid, '.system_generated', 'logs');
  mkdirSync(logsDir, { recursive: true });
  const transcriptPath = join(logsDir, 'transcript.jsonl');

  try {
    const line1 = JSON.stringify({
      type: 'PLANNER_RESPONSE',
      thinking: 'Inspecting project structure before editing.\n\nChecking cached entries next.',
    });
    writeFileSync(transcriptPath, `${line1}\n`, 'utf8');

    const cfg = createDefaultConfig({ USERPROFILE: dir });
    const cache = new TranslationCache(join(dir, 'cache.json'));
    const logs = new TranslationLogStore(join(dir, 'logs.json'));
    let calls = 0;
    const translator = new TranslatorService({
      getConfig: () => cfg,
      cache,
      logs,
      providerImpl: async (items) => {
        calls += 1;
        const out = {};
        for (const it of items) out[it.id] = `译:${it.masked}`;
        return out;
      },
    });

    const pre = new ThoughtPretranslateService({
      getConfig: () => cfg,
      translator,
      env: { AGY_APP_DATA_DIR: dir, USERPROFILE: dir },
    });
    pre.activeConversationId = cid;
    await pre.tick();

    assert.equal(calls, 1);
    assert.equal(cache.size(), 2);

    // 前端随后展开同一思考块请求翻译时，应当 100% 命中共享缓存不再请求远端
    const hit = await translator.translateBatch({
      module: 'desktop.thought',
      kind: 'thought',
      items: [{ id: 'p0', text: 'Inspecting project structure before editing.' }],
    });
    assert.equal(hit.cacheHits, 1);
    assert.equal(hit.translations.p0, '译:Inspecting project structure before editing.');
    assert.equal(calls, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
