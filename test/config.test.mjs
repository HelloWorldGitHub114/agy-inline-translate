import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  checkChannelReadiness,
  loadConfig,
  normalizeOriginSlot,
  resolveChannelRuntime,
  saveConfigPatch,
  toPublicConfig,
} from '../lib/config.mjs';

test('默认配置使用免 Key Bing 且开箱即用', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-tr-cfg-'));
  try {
    const cfg = loadConfig(join(dir, 'config.json'), { USERPROFILE: dir });
    assert.equal(cfg.primary.provider, 'bing');
    assert.equal(cfg.channels.thought.provider, 'inherit');
    assert.equal(cfg.channels.stepPlan.provider, 'inherit');
    assert.equal(cfg.toggles.stepPlan, true);
    assert.equal(cfg.toggles.thought, true);
    assert.equal(cfg.toggles.thoughtPretranslate, true);
    assert.equal(cfg.toggles.swarm, true);
    const rt = resolveChannelRuntime(cfg, 'primary');
    assert.equal(checkChannelReadiness(rt).ready, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('API Key 按 provider 与 origin 严格隔离且不向前端泄露明文', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-tr-key-'));
  const cfgPath = join(dir, 'config.json');
  try {
    saveConfigPatch(cfgPath, {
      primary: {
        provider: 'openai',
        baseUrl: 'https://api.deepseek.com/v1',
        model: 'deepseek-chat',
        apiKey: 'sk-deepseek-secret-123456',
      },
    }, { USERPROFILE: dir });

    let cfg = loadConfig(cfgPath, { USERPROFILE: dir });
    const slotA = normalizeOriginSlot('openai', 'https://api.deepseek.com/v1');
    assert.equal(cfg.apiKeysBySlot[slotA], 'sk-deepseek-secret-123456');

    // 切换到另一个 Base URL 时绝不能复用旧站点的 Key
    saveConfigPatch(cfgPath, {
      primary: {
        provider: 'openai',
        baseUrl: 'https://api.openai.com/v1',
        model: 'gpt-4.1-mini',
      },
    }, { USERPROFILE: dir });

    cfg = loadConfig(cfgPath, { USERPROFILE: dir });
    const rtOpenAI = resolveChannelRuntime(cfg, 'primary');
    assert.equal(rtOpenAI.apiKey, '');
    assert.equal(checkChannelReadiness(rtOpenAI).ready, false);

    // 切回 DeepSeek 时原 Key 自动恢复
    saveConfigPatch(cfgPath, {
      primary: {
        provider: 'openai',
        baseUrl: 'https://api.deepseek.com/v1',
        model: 'deepseek-chat',
      },
    }, { USERPROFILE: dir });
    cfg = loadConfig(cfgPath, { USERPROFILE: dir });
    const rtDeepSeek = resolveChannelRuntime(cfg, 'primary');
    assert.equal(rtDeepSeek.apiKey, 'sk-deepseek-secret-123456');

    // 脱敏输出绝不含明文 Key
    const pub = toPublicConfig(cfg, { USERPROFILE: dir });
    assert.ok(!JSON.stringify(pub).includes('sk-deepseek-secret-123456'));
    assert.equal(pub.primary.hasApiKey, true);
    assert.match(pub.primary.maskedApiKey, /^sk-d•+3456$/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('全五模块支持独立通道分流且默认跟随主引擎', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-tr-split-'));
  const cfgPath = join(dir, 'config.json');
  try {
    saveConfigPatch(cfgPath, {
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
    }, { USERPROFILE: dir });

    const cfg = loadConfig(cfgPath, { USERPROFILE: dir });
    assert.equal(resolveChannelRuntime(cfg, 'primary').provider, 'bing');
    assert.equal(resolveChannelRuntime(cfg, 'stepPlan').provider, 'bing');
    assert.equal(resolveChannelRuntime(cfg, 'stepPlan').inheritsPrimary, true);
    assert.equal(resolveChannelRuntime(cfg, 'swarm').provider, 'google');
    assert.equal(resolveChannelRuntime(cfg, 'swarm').inheritsPrimary, false);

    const tRt = resolveChannelRuntime(cfg, 'thought');
    assert.equal(tRt.provider, 'openai');
    assert.equal(tRt.model, 'qwen2.5:7b');
    assert.equal(checkChannelReadiness(tRt).ready, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
