import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { buildInjectedScript } from '../lib/injected-client.mjs';

/**
 * 构造最小浏览器 DOM 沙盒，用于直接运行并验证注入脚本的真实 DOM 翻译、
 * 实时计时器后缀拼接、在途请求合并、双击切回原文与 teardown 还原行为。
 */
function createDomSandbox({ focusText, onTranslate }) {
  const listeners = new Map();
  let observerCb = null;

  const textNode = {
    nodeType: 3,
    isConnected: true,
    nodeValue: focusText,
    parentElement: null,
  };

  const focusEl = {
    nodeType: 1,
    tagName: 'DIV',
    isConnected: true,
    title: '',
    classList: { contains: () => false },
    getAttribute: (name) => (name === 'data-testid' ? 'agent-loading' : null),
    hasAttribute: () => false,
    closest: () => null,
    getBoundingClientRect: () => ({ top: 20, bottom: 40, width: 180, height: 20 }),
    addEventListener: (ev, fn) => {
      const list = listeners.get(ev) || [];
      list.push(fn);
      listeners.set(ev, list);
    },
    dispatchEvent: (evName) => {
      const list = listeners.get(evName) || [];
      for (const fn of list) fn({ stopPropagation: () => {} });
    },
    parentElement: null,
  };
  textNode.parentElement = focusEl;

  class FakeMutationObserver {
    constructor(cb) {
      observerCb = cb;
    }
    observe() {}
    disconnect() {}
  }

  const document = {
    visibilityState: 'visible',
    documentElement: { clientHeight: 900 },
    querySelectorAll: (sel) => (sel.includes('agent-loading') ? [focusEl] : []),
    createTreeWalker: (root) => {
      let idx = 0;
      const nodes = root === focusEl ? [textNode] : [];
      return {
        nextNode: () => (idx < nodes.length ? nodes[idx++] : null),
      };
    },
    addEventListener: () => {},
    removeEventListener: () => {},
  };

  const sandbox = {
    window: null,
    document,
    NodeFilter: { SHOW_TEXT: 4 },
    MutationObserver: FakeMutationObserver,
    requestAnimationFrame: (fn) => setTimeout(fn, 0),
    setTimeout,
    clearTimeout,
    Date,
    console,
    addEventListener: () => {},
    removeEventListener: () => {},
    innerHeight: 900,
    location: { href: 'http://localhost/c/11111111-2222-3333-4444-555555555555' },
  };
  sandbox.window = sandbox;
  sandbox.__agyInlineTranslateSend = (raw) => {
    const msg = JSON.parse(raw);
    if (msg.action === 'translate') {
      onTranslate(msg.reqId, msg.payload, (res) => {
        sandbox.__agyInlineTranslateRecv(msg.reqId, res);
      });
    }
  };

  const script = buildInjectedScript({
    mode: 'desktop',
    initialConfig: {
      targetLang: 'zh-Hans',
      toggles: { focus: true, stepPlan: false, thought: false, swarm: false },
      readiness: { focus: true },
    },
  });
  // 同时验证生成脚本无语法错误
  new Function(script);
  vm.runInNewContext(script, sandbox);

  const mutateFocusText = (nextText) => {
    textNode.nodeValue = nextText;
    if (observerCb) {
      observerCb([{ target: textNode }]);
    }
  };

  return { sandbox, textNode, focusEl, mutateFocusText };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('注入脚本完全跳过 Compacting 与倒计时静态标签，每秒跳秒零请求', async () => {
  const calls = [];
  const { textNode, mutateFocusText, sandbox } = createDomSandbox({
    focusText: 'Compacting · 31s',
    onTranslate: (reqId, payload, reply) => {
      calls.push(payload);
      reply({ translations: {} });
    },
  });

  await sleep(160);
  mutateFocusText('Compacting · 32s');
  await sleep(280);
  mutateFocusText('Compacting · 1m 10s');
  await sleep(280);
  mutateFocusText('Waiting for 4m timer, 59s remaining');
  await sleep(280);

  assert.equal(calls.length, 0);
  assert.equal(textNode.nodeValue, 'Waiting for 4m timer, 59s remaining');
  sandbox.__agyInlineTranslateTeardown();
});

test('动态焦点带实时计时后缀时只翻译核心文案一次，等待期与后续跳秒不重复请求且秒数精准同步', async () => {
  const calls = [];
  let pendingReply = null;

  const { textNode, focusEl, mutateFocusText, sandbox } = createDomSandbox({
    focusText: 'Using browser · Search for field 2… (8s)',
    onTranslate: (reqId, payload, reply) => {
      calls.push(payload);
      pendingReply = () => {
        const out = {};
        for (const it of payload.items) {
          if (it.text === 'Using browser · Search for field 2…') {
            out[it.id] = '使用浏览器 · 搜索字段 2…';
          }
        }
        reply({ translations: out });
      };
    },
  });

  // 等待首次扫描与 flush（90ms）
  await sleep(160);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].items.length, 1);
  assert.equal(calls[0].items[0].text, 'Using browser · Search for field 2…');

  // 模拟翻译请求尚在途时，宿主把秒数从 (8s) 跳到 (9s)
  mutateFocusText('Using browser · Search for field 2… (9s)');
  await sleep(280);
  // 在途请求合并：绝不能发出第 2 次翻译请求
  assert.equal(calls.length, 1);

  // 翻译回包：应自动贴合当前最新秒数 (9s) 而非旧的 (8s)
  pendingReply();
  await sleep(20);
  assert.equal(textNode.nodeValue, '使用浏览器 · 搜索字段 2… (9s)');

  // 后续宿主继续跳到 (10s)：直接走本地缓存，零新请求，译文稳定不闪烁
  mutateFocusText('Using browser · Search for field 2… (10s)');
  await sleep(280);
  assert.equal(calls.length, 1);
  assert.equal(textNode.nodeValue, '使用浏览器 · 搜索字段 2… (10s)');

  // 用户双击切回原文后，宿主继续跳到 (11s) 应保持原文且跟随新秒数
  focusEl.dispatchEvent('dblclick');
  assert.equal(textNode.nodeValue, 'Using browser · Search for field 2… (10s)');
  mutateFocusText('Using browser · Search for field 2… (11s)');
  await sleep(280);
  assert.equal(textNode.nodeValue, 'Using browser · Search for field 2… (11s)');
  assert.equal(calls.length, 1);

  // 再次双击切回译文时直接贴合最新秒数 (11s)，卸载后无损还原
  focusEl.dispatchEvent('dblclick');
  assert.equal(textNode.nodeValue, '使用浏览器 · 搜索字段 2… (11s)');
  sandbox.__agyInlineTranslateTeardown();
  assert.equal(textNode.nodeValue, 'Using browser · Search for field 2… (11s)');
});
