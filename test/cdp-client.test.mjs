import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyCdpTarget } from '../lib/cdp-client.mjs';

const ws = 'ws://127.0.0.1:2999/devtools/page/TEST';

test('打开本插件侧边面板时，主窗口 URL 带 ?tab=sidecar__agy-inline-translate 仍准确识别为 desktop', () => {
  assert.equal(
    classifyCdpTarget({
      type: 'page',
      url: 'http://127.0.0.1:3007/c/f5c7fc02-3ebd-47e8-9409-babb690b625b?project=outside-of-project&tab=sidecar__agy-inline-translate%2Finline_translate__%2F',
      webSocketDebuggerUrl: ws,
    }),
    'desktop',
  );
});

test('打开蜂群侧边面板时，主窗口 URL 带 ?tab=sidecar__swarm--swarm_board 仍准确识别为 desktop 而非 swarm', () => {
  assert.equal(
    classifyCdpTarget({
      type: 'page',
      url: 'http://127.0.0.1:3007/c/f5c7fc02-3ebd-47e8-9409-babb690b625b?tab=sidecar__swarm--swarm_board',
      webSocketDebuggerUrl: ws,
    }),
    'desktop',
  );
});

test('准确排除本插件侧边栏 iframe 与其他无关插件 iframe，准确识别蜂群看板 iframe', () => {
  assert.equal(
    classifyCdpTarget({
      type: 'iframe',
      url: 'plugin://agy-inline-translate--inline_translate-3082/?token=abc&conversationId=123',
      webSocketDebuggerUrl: ws,
    }),
    null,
  );

  assert.equal(
    classifyCdpTarget({
      type: 'iframe',
      url: 'plugin://agy-market--market-3081/?token=abc',
      webSocketDebuggerUrl: ws,
    }),
    null,
  );

  assert.equal(
    classifyCdpTarget({
      type: 'iframe',
      url: 'plugin://swarm--swarm_board-3099/?token=abc',
      webSocketDebuggerUrl: ws,
    }),
    'swarm',
  );

  assert.equal(
    classifyCdpTarget({
      type: 'iframe',
      url: 'http://127.0.0.1:3007/swarm_board/view?id=1',
      webSocketDebuggerUrl: ws,
    }),
    'swarm',
  );
});

test('排除本地自托管 Sidecar 端口页面与 data/devtools 页面', () => {
  assert.equal(
    classifyCdpTarget(
      {
        type: 'page',
        url: 'http://127.0.0.1:3082/?token=abc',
        webSocketDebuggerUrl: ws,
      },
      { selfPort: 3082 },
    ),
    null,
  );

  assert.equal(
    classifyCdpTarget({
      type: 'page',
      url: 'data:text/html,<!doctype html>',
      webSocketDebuggerUrl: ws,
    }),
    null,
  );

  assert.equal(
    classifyCdpTarget({
      type: 'page',
      url: 'devtools://devtools/bundled/inspector.html',
      webSocketDebuggerUrl: ws,
    }),
    null,
  );
});
