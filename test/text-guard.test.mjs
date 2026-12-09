import assert from 'node:assert/strict';
import test from 'node:test';
import {
  looksLikeCodeOrCommand,
  needsTranslation,
  protectTechnicalTokens,
  restoreTechnicalTokens,
} from '../lib/text-guard.mjs';

test('纯命令、文件路径和代码标识符被跳过', () => {
  assert.equal(looksLikeCodeOrCommand('git status --short'), true);
  assert.equal(looksLikeCodeOrCommand('E:\\Projects\\agy-inline-translate\\lib\\config.mjs'), true);
  assert.equal(looksLikeCodeOrCommand('https://github.com/HelloWorldGitHub114'), true);
  assert.equal(looksLikeCodeOrCommand('camelCaseIdentifier'), true);
  assert.equal(looksLikeCodeOrCommand('v0.1.0'), true);
  assert.equal(looksLikeCodeOrCommand('Inspecting workspace files to locate config'), false);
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
