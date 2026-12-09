import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createSidecarRuntime } from '../sidecars/inline_translate/main.mjs';

test('Sidecar HTTP 鉴权、配置更新、测试与日志接口完整可用', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-tr-http-'));
  const token = 'test-ui-token-xyz';
  const runtime = createSidecarRuntime({
    env: {
      AGY_INLINE_TRANSLATE_DATA_DIR: dir,
      USERPROFILE: dir,
    },
    uiToken: token,
    enableCdp: false,
    providerImpl: async (items) => {
      const out = {};
      for (const it of items) out[it.id] = `译:${it.masked}`;
      return out;
    },
    fetchModelsImpl: async () => ['deepseek-chat', 'deepseek-reasoner'],
  });

  const { port } = await runtime.start(0);
  const base = `http://127.0.0.1:${port}`;
  const authHeaders = { 'X-Sidecar-Token': token };

  try {
    // 1. 未带令牌拒绝访问
    const unauth = await fetch(`${base}/api/state`);
    assert.equal(unauth.status, 401);

    // 2. 携带令牌返回公开状态
    const stateRes = await fetch(`${base}/api/state`, { headers: authHeaders });
    assert.equal(stateRes.status, 200);
    const stateJson = await stateRes.json();
    assert.equal(stateJson.ok, true);
    assert.equal(stateJson.config.primary.provider, 'bing');

    // 3. 保存配置并检查脱敏
    const saveRes = await fetch(`${base}/api/config`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        toggles: { stepPlan: false, swarm: true, thoughtPretranslate: true },
        channels: {
          thought: {
            provider: 'openai',
            baseUrl: 'https://api.deepseek.com/v1',
            model: 'deepseek-chat',
            apiKey: 'sk-topsecret-9999',
          },
        },
      }),
    });
    assert.equal(saveRes.status, 200);
    const saveJson = await saveRes.json();
    assert.equal(saveJson.config.toggles.stepPlan, false);
    assert.equal(saveJson.config.channels.thought.hasApiKey, true);
    assert.ok(!JSON.stringify(saveJson).includes('sk-topsecret-9999'));

    // 4. 测试翻译连接与日志产生
    const testRes = await fetch(`${base}/api/test`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ channel: 'primary' }),
    });
    const testJson = await testRes.json();
    assert.equal(testJson.ok, true);
    assert.ok(testJson.sampleDst.startsWith('译:'));

    const logsRes = await fetch(`${base}/api/logs`, { headers: authHeaders });
    const logsJson = await logsRes.json();
    assert.ok(logsJson.logs.length >= 1);

    // 5. 拉取模型列表
    const modelsRes = await fetch(`${base}/api/models`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ channel: 'thought' }),
    });
    const modelsJson = await modelsRes.json();
    assert.deepEqual(modelsJson.models, ['deepseek-chat', 'deepseek-reasoner']);

    // 6. 首页 HTML 正常返回
    const htmlRes = await fetch(`${base}/?token=${encodeURIComponent(token)}`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.ok(html.includes('AGY 原地实时翻译'));
  } finally {
    await runtime.stop({ restoreDom: false });
    rmSync(dir, { recursive: true, force: true });
  }
});
