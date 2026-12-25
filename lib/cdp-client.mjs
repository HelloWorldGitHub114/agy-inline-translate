/**
 * 本机 Antigravity CDP 发现与零侵入双向绑定托管器。
 *
 * 设计缘由：
 * - 不修改官方安装包 app.asar，完全通过本机 CDP 动态注入原位翻译脚本。
 * - 使用 CDP 原生 Runtime.addBinding 建立页面到 Sidecar 的私有回调通道，彻底绕过
 *   Electron 页面的 CSP、Mixed Content 与 plugin:// 跨源限制，且无需对外暴露免鉴权翻译接口。
 * - 同时托管主窗口页面（desktop 模式）与蜂群看板 iframe（swarm 模式），支持页面重载自动重注、
 *   配置热推送以及停用/退出时自动还原所有已翻译 DOM。
 */
import { existsSync, readFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { toInjectedClientConfig } from './config.mjs';
import { buildInjectedScript } from './injected-client.mjs';
import { getDevToolsActivePortCandidates } from './paths.mjs';
import { extractConversationIdFromUrl } from './thought-pretranslate.mjs';

const BINDING_NAME = '__agyInlineTranslateSend';
const SCAN_INTERVAL_MS = 4000;
const HTTP_PROBE_TIMEOUT_MS = 1200;

function fetchLocalJson(port, pathName, timeoutMs = HTTP_PROBE_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const req = httpRequest({
      hostname: '127.0.0.1',
      port,
      path: pathName,
      method: 'GET',
      timeout: timeoutMs,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        if (res.statusCode !== 200) {
          reject(new Error(`HTTP ${res.statusCode}`));
          return;
        }
        try {
          resolve(JSON.parse(text));
        } catch (err) {
          reject(err);
        }
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end();
  });
}

/**
 * 探测本机可用的 Antigravity CDP 端口。
 */
export async function discoverCdpPort({ portOverride = 0, env = process.env } = {}) {
  const candidates = [];
  if (Number.isInteger(portOverride) && portOverride > 0 && portOverride <= 65535) {
    candidates.push({ port: portOverride, source: 'override' });
  }

  for (const filePath of getDevToolsActivePortCandidates(env)) {
    try {
      if (!existsSync(filePath)) continue;
      const firstLine = readFileSync(filePath, 'utf8').split(/\r?\n/)[0]?.trim();
      const port = Number.parseInt(firstLine || '', 10);
      if (Number.isInteger(port) && port > 0 && port <= 65535) {
        candidates.push({ port, source: filePath });
      }
    } catch {}
  }

  // 兜底探测常见默认端口 9222
  candidates.push({ port: 9222, source: 'fallback:9222' });

  const seen = new Set();
  for (const cand of candidates) {
    if (seen.has(cand.port)) continue;
    seen.add(cand.port);
    try {
      const list = await fetchLocalJson(cand.port, '/json/list');
      if (Array.isArray(list)) {
        return { port: cand.port, source: cand.source, targets: list };
      }
    } catch {}
  }
  return null;
}

/**
 * 判断某个 CDP target 属于主窗口、蜂群看板，还是应当忽略。
 *
 * 设计缘由：
 * - Antigravity 打开任意右侧 Sidecar 面板时，会把 `?tab=sidecar__<plugin>...` 写进主窗口的 URL query。
 * - 因此必须基于 URL 的 protocol / hostname / pathname 做结构化判定，避免主窗口因 query 中带有
 *   `agy-inline-translate` 或 `swarm_board` 被误排除或误判为蜂群模式。
 */
export function classifyCdpTarget(target, { selfPort = 0 } = {}) {
  if (!target || !target.webSocketDebuggerUrl) return null;
  const rawUrl = String(target.url || '').trim();
  const type = String(target.type || '');
  if (!rawUrl) return null;

  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }

  const protocol = parsed.protocol.toLowerCase();
  const host = parsed.hostname.toLowerCase();
  const pathname = parsed.pathname.toLowerCase();

  // 排除调试器与空白/数据页
  if (protocol === 'devtools:' || protocol === 'data:' || protocol === 'about:') {
    return null;
  }

  // plugin:// 协议用于所有插件侧边栏 iframe，按 host 精确区分
  if (protocol === 'plugin:') {
    if (host.includes('agy-inline-translate') || host.includes('inline_translate')) {
      return null;
    }
    if (host.startsWith('swarm--') || host.includes('swarm_board') || pathname.includes('swarm_board')) {
      return 'swarm';
    }
    return null;
  }

  const isLocalHttp = (protocol === 'http:' || protocol === 'https:')
    && (host === '127.0.0.1' || host === 'localhost' || host === '[::1]');

  // 排除直接通过本地 HTTP 打开的本插件自身配置页
  if (isLocalHttp) {
    if (selfPort > 0 && Number.parseInt(parsed.port || '0', 10) === selfPort) {
      return null;
    }
    if (pathname.includes('agy-inline-translate') || pathname.includes('inline_translate')) {
      return null;
    }
  }

  // 独立的蜂群看板页面/iframe（只看 pathname，不看主窗口的 ?tab=... 查询参数）
  if (pathname.includes('swarm_board')) {
    return 'swarm';
  }

  // 主工作台窗口（通常为 http(s)://127.0.0.1:<port>/... 或本地桌面端主 page）
  if (type === 'page' && (isLocalHttp || protocol === 'file:')) {
    return 'desktop';
  }

  return null;
}

class TargetSession {
  constructor({ target, mode, manager }) {
    this.id = String(target.id);
    this.url = String(target.url || '');
    this.title = String(target.title || '');
    this.wsUrl = String(target.webSocketDebuggerUrl);
    this.mode = mode;
    this.manager = manager;
    this.ws = null;
    this.nextCmdId = 1;
    this.pending = new Map();
    this.injected = false;
    this.closed = false;
    this.stats = { translatedCount: 0, lastActiveAt: 0 };
  }

  async connect() {
    if (typeof WebSocket !== 'function') {
      throw new Error('当前 Node.js 运行时不支持原生 WebSocket（需 Node 20+）');
    }
    await new Promise((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl);
      this.ws = ws;
      const timer = setTimeout(() => {
        try { ws.close(); } catch {}
        reject(new Error('连接 CDP target 超时'));
      }, 6000);

      ws.addEventListener('open', () => {
        clearTimeout(timer);
        resolve();
      });
      ws.addEventListener('message', (ev) => {
        this.handleMessage(String(ev.data || ''));
      });
      ws.addEventListener('close', () => {
        this.handleClose();
      });
      ws.addEventListener('error', (err) => {
        clearTimeout(timer);
        if (!this.injected) reject(new Error(err?.message || 'CDP WebSocket 连接失败'));
      });
    });

    await this.send('Runtime.enable');
    await this.send('Runtime.addBinding', { name: BINDING_NAME });
    await this.injectCurrentScript();
  }

  send(method, params = {}) {
    if (this.closed || !this.ws || this.ws.readyState !== 1) {
      return Promise.reject(new Error('CDP 会话未连接'));
    }
    const id = this.nextCmdId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP ${method} 超时`));
      }, 8000);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  async evaluate(expression) {
    return this.send('Runtime.evaluate', {
      expression,
      awaitPromise: false,
      returnByValue: false,
      silent: true,
    });
  }

  async injectCurrentScript() {
    const clientConfig = toInjectedClientConfig(this.manager.getConfig());
    const script = buildInjectedScript({
      mode: this.mode,
      initialConfig: clientConfig,
      bindingName: BINDING_NAME,
    });
    await this.evaluate(script);
    this.injected = true;
    this.stats.lastActiveAt = Date.now();
  }

  async pushConfig(clientConfig) {
    if (!this.injected || this.closed) return;
    const json = JSON.stringify(clientConfig);
    await this.evaluate(`window.__agyInlineTranslateApplyConfig && window.__agyInlineTranslateApplyConfig(${json});`).catch(() => {});
  }

  async clearClientCache() {
    if (!this.injected || this.closed) return;
    await this.evaluate('window.__agyInlineTranslateClearCache && window.__agyInlineTranslateClearCache();').catch(() => {});
  }

  async teardownAndClose() {
    if (this.injected && !this.closed) {
      await this.evaluate('window.__agyInlineTranslateTeardown && window.__agyInlineTranslateTeardown();').catch(() => {});
    }
    this.close();
  }

  close() {
    this.closed = true;
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error('CDP 会话已关闭'));
    }
    this.pending.clear();
    if (this.ws) {
      try { this.ws.close(); } catch {}
      this.ws = null;
    }
  }

  handleClose() {
    this.closed = true;
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error('CDP 连接已断开'));
    }
    this.pending.clear();
    this.manager.onSessionClosed(this.id);
  }

  handleMessage(raw) {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }

    if (msg.id && this.pending.has(msg.id)) {
      const p = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) p.reject(new Error(msg.error.message || 'CDP 调用失败'));
      else p.resolve(msg.result);
      return;
    }

    // 页面发生热重载/重新导航时重新注册脚本
    if (msg.method === 'Runtime.executionContextCreated' && this.injected) {
      this.injectCurrentScript().catch(() => {});
      return;
    }

    if (msg.method === 'Runtime.bindingCalled' && msg.params?.name === BINDING_NAME) {
      this.handleBindingPayload(String(msg.params.payload || '')).catch(() => {});
    }
  }

  async handleBindingPayload(payloadStr) {
    let req;
    try {
      req = JSON.parse(payloadStr);
    } catch {
      return;
    }
    const reqId = String(req?.reqId || '');
    if (!reqId) return;

    if (req.action === 'active_conversation') {
      const cid = String(req.payload?.conversationId || '').trim();
      if (cid && typeof this.manager.onActiveConversation === 'function') {
        this.manager.onActiveConversation(cid);
      }
      return;
    }

    if (req.action === 'translate') {
      const payload = req.payload || {};
      const result = await this.manager.translator.translateBatch({
        module: String(payload.module || `${this.mode}.dom`),
        kind: String(payload.kind || 'general'),
        items: Array.isArray(payload.items) ? payload.items : [],
        force: Boolean(payload.force),
      });
      const count = Object.keys(result.translations || {}).length;
      if (count > 0) {
        this.stats.translatedCount += count;
        this.stats.lastActiveAt = Date.now();
      }
      const replyJson = JSON.stringify({
        ok: !result.error || count > 0,
        translations: result.translations || {},
        error: result.error || '',
      });
      await this.evaluate(
        `window.__agyInlineTranslateRecv && window.__agyInlineTranslateRecv(${JSON.stringify(reqId)}, ${replyJson});`,
      ).catch(() => {});
    }
  }
}

export class CdpBridgeManager {
  constructor({ getConfig, translator, onActiveConversation = null, getSelfPort = null, env = process.env } = {}) {
    this.getConfig = getConfig;
    this.translator = translator;
    this.onActiveConversation = onActiveConversation;
    this.getSelfPort = getSelfPort;
    this.env = env;
    this.sessions = new Map();
    this.timer = null;
    this.scanning = false;
    this.status = {
      connected: false,
      port: 0,
      source: '',
      desktopCount: 0,
      swarmCount: 0,
      lastError: '',
      lastScanAt: '',
    };
  }

  start() {
    if (this.timer) return;
    this.scanNow().catch(() => {});
    this.timer = setInterval(() => {
      this.scanNow().catch(() => {});
    }, SCAN_INTERVAL_MS);
    if (typeof this.timer.unref === 'function') this.timer.unref();
  }

  async stop({ restoreDom = true } = {}) {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    const list = [...this.sessions.values()];
    this.sessions.clear();
    await Promise.all(list.map((s) => (restoreDom ? s.teardownAndClose() : Promise.resolve(s.close()))));
    this.updateStatusSummary();
  }

  onSessionClosed(id) {
    this.sessions.delete(id);
    this.updateStatusSummary();
  }

  updateStatusSummary() {
    let desktopCount = 0;
    let swarmCount = 0;
    for (const s of this.sessions.values()) {
      if (s.closed) continue;
      if (s.mode === 'desktop') desktopCount += 1;
      else if (s.mode === 'swarm') swarmCount += 1;
    }
    this.status.desktopCount = desktopCount;
    this.status.swarmCount = swarmCount;
    this.status.connected = (desktopCount + swarmCount) > 0;
  }

  getStatus() {
    this.updateStatusSummary();
    return {
      ...this.status,
      targets: [...this.sessions.values()].map((s) => ({
        id: s.id,
        mode: s.mode,
        title: s.title,
        injected: s.injected,
        translatedCount: s.stats.translatedCount,
      })),
    };
  }

  async broadcastConfig() {
    const clientConfig = toInjectedClientConfig(this.getConfig());
    await Promise.all([...this.sessions.values()].map((s) => s.pushConfig(clientConfig)));
  }

  async clearClientCaches() {
    await Promise.all([...this.sessions.values()].map((s) => s.clearClientCache()));
  }

  async scanNow() {
    if (this.scanning) return this.getStatus();
    this.scanning = true;
    try {
      const cfg = this.getConfig();
      const found = await discoverCdpPort({
        portOverride: cfg?.cdpPortOverride || 0,
        env: this.env,
      });
      this.status.lastScanAt = new Date().toISOString();

      if (!found) {
        this.status.port = 0;
        this.status.source = '';
        this.status.lastError = '未检测到本机 CDP 调试端口（可开启 AGY CDP Keeper 或使用 --remote-debugging-port=9222 启动客户端）';
        // 端口消失时清理失活会话
        for (const [id, s] of this.sessions.entries()) {
          s.close();
          this.sessions.delete(id);
        }
        this.updateStatusSummary();
        return this.getStatus();
      }

      this.status.port = found.port;
      this.status.source = found.source;
      this.status.lastError = '';

      const selfPort = typeof this.getSelfPort === 'function' ? (this.getSelfPort() || 0) : 0;
      const liveIds = new Set();
      for (const target of found.targets) {
        const mode = classifyCdpTarget(target, { selfPort });
        if (!mode) continue;
        if (mode === 'desktop' && typeof this.onActiveConversation === 'function') {
          const cid = extractConversationIdFromUrl(target.url);
          if (cid) this.onActiveConversation(cid);
        }
        const id = String(target.id);
        liveIds.add(id);

        const existing = this.sessions.get(id);
        if (existing && !existing.closed) {
          existing.title = String(target.title || existing.title);
          continue;
        }

        const session = new TargetSession({ target, mode, manager: this });
        this.sessions.set(id, session);
        try {
          await session.connect();
        } catch (err) {
          session.close();
          this.sessions.delete(id);
          this.status.lastError = err?.message || String(err);
        }
      }

      // 清理已关闭的页面会话
      for (const [id, s] of this.sessions.entries()) {
        if (!liveIds.has(id)) {
          s.close();
          this.sessions.delete(id);
        }
      }

      this.updateStatusSummary();
      if (!this.status.connected && !this.status.lastError) {
        this.status.lastError = `已检测到本机 CDP 端口 (${found.port})，但当前未发现可连接的工作台窗口`;
      }
      return this.getStatus();
    } finally {
      this.scanning = false;
    }
  }
}
