import assert from 'node:assert/strict';
import test from 'node:test';
import {
  isStaticUiLabel,
  looksLikeCodeOrCommand,
  needsTranslation,
  protectTechnicalTokens,
  restoreTechnicalTokens,
  splitVolatileTimeSuffix,
} from '../lib/text-guard.mjs';

test('纯命令、文件路径、数字开头文件名、MCP 服务名和代码标识符被跳过', () => {
  assert.equal(looksLikeCodeOrCommand('git status --short'), true);
  assert.equal(looksLikeCodeOrCommand('E:\\Projects\\agy-inline-translate\\lib\\config.mjs'), true);
  assert.equal(looksLikeCodeOrCommand('https://github.com/HelloWorldGitHub114'), true);
  assert.equal(looksLikeCodeOrCommand('camelCaseIdentifier'), true);
  assert.equal(looksLikeCodeOrCommand('v0.1.0'), true);
  assert.equal(looksLikeCodeOrCommand('390x844-full.png'), true);
  assert.equal(looksLikeCodeOrCommand('1026_elevated_hand_v2_zoom.png'), true);
  assert.equal(looksLikeCodeOrCommand('· magpie-memory'), true);
  assert.equal(looksLikeCodeOrCommand('· magpie-browser'), true);
  assert.equal(looksLikeCodeOrCommand('Inspecting workspace files to locate config'), false);
  assert.equal(looksLikeCodeOrCommand('· Read workspace config file'), false);
});

test('实时计时器后缀拆分准确且不误伤正文内嵌时长', () => {
  assert.deepEqual(splitVolatileTimeSuffix('Compacting · 31s'), {
    core: 'Compacting',
    suffix: ' · 31s',
  });
  assert.deepEqual(splitVolatileTimeSuffix('Compacting · 1m 10s'), {
    core: 'Compacting',
    suffix: ' · 1m 10s',
  });
  assert.deepEqual(splitVolatileTimeSuffix('Using browser · Thinking (10s)…'), {
    core: 'Using browser · Thinking',
    suffix: ' (10s)…',
  });
  assert.deepEqual(splitVolatileTimeSuffix('Using browser · Search for field 2… (8s)'), {
    core: 'Using browser · Search for field 2…',
    suffix: ' (8s)',
  });
  // 非末尾时长不被拆切
  assert.deepEqual(splitVolatileTimeSuffix('Sample IO counters for 12s to verify period'), {
    core: 'Sample IO counters for 12s to verify period',
    suffix: '',
  });
});

test('固定静态状态词与实时计时模板主动跳过，动态文案正常保留', () => {
  assert.equal(isStaticUiLabel('Compacting'), true);
  assert.equal(isStaticUiLabel('Compacting...'), true);
  assert.equal(isStaticUiLabel('Compacting · 31s'), true);
  assert.equal(isStaticUiLabel('Compacting · 1m 10s'), true);
  assert.equal(isStaticUiLabel('Compacting conversation...'), true);
  assert.equal(isStaticUiLabel('Waiting for 4m timer, 59s remaining'), true);
  assert.equal(isStaticUiLabel('Waiting for 1m 15s timer, 1 task running'), true);
  assert.equal(isStaticUiLabel('Thinking · 12s'), true);
  assert.equal(isStaticUiLabel('Thought for 16s'), true);
  assert.equal(isStaticUiLabel('Hook Json PreInvocation'), true);
  assert.equal(isStaticUiLabel('4/4 steps'), true);

  // 动态 AI 文案不应被当成静态 UI 跳过
  assert.equal(isStaticUiLabel('Using browser · Search for field 2… (8s)'), false);
  assert.equal(isStaticUiLabel('Updating spec doc and committing changes'), false);
  assert.equal(isStaticUiLabel('Compacting database tables to reduce disk usage'), false);
});

test('语种判定正确区分中英文混合与纯英文', () => {
  assert.equal(needsTranslation('Analyzing project structure and dependencies', 'zh-Hans'), true);
  assert.equal(needsTranslation('正在检查 API 配置和 CDP 端口状态', 'zh-Hans'), false);
  assert.equal(needsTranslation('git commit -m "fix bug"', 'zh-Hans'), false);
});

test('技术符号占位符保护与还原准确无损', () => {
  const src = 'Checking `lib/config.mjs` at E:\\Projects\\demo\\a.mjs for @worker-1 in #12 via https://example.com --strict';
  const { masked, tokens } = protectTechnicalTokens(src);
  assert.ok(!masked.includes('lib/config.mjs'));
  assert.ok(!masked.includes('E:\\Projects\\demo\\a.mjs'));
  assert.ok(!masked.includes('https://example.com'));
  assert.ok(tokens.length >= 5);

  // 模拟翻译引擎在占位符两侧加了空格或改成中文书名号
  const fakeTranslated = masked
    .replace('Checking', '正在检查')
    .replace('⟪T0⟫', '《 T0 》');
  const restored = restoreTechnicalTokens(fakeTranslated, tokens);
  assert.ok(restored.includes('`lib/config.mjs`'));
  assert.ok(restored.includes('E:\\Projects\\demo\\a.mjs'));
  assert.ok(restored.includes('@worker-1'));
  assert.ok(restored.includes('#12'));
  assert.ok(restored.includes('https://example.com'));
  assert.ok(restored.includes('--strict'));
});

test('步骤标题中独立文件名受占位符保护', () => {
  const { masked, tokens } = protectTechnicalTokens('Ran inspect transcript.jsonl structure for thinking blocks');
  assert.ok(!masked.includes('transcript.jsonl'));
  const restored = restoreTechnicalTokens(masked.replace('Ran inspect', '运行了检查'), tokens);
  assert.ok(restored.includes('transcript.jsonl'));
});
