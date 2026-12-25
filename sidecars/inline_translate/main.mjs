/**
 * AGY 原地翻译 Sidecar 守护进程与右侧 Aux Pane 配置/诊断服务端。
 *
 * 设计缘由：
 * - 由 Antigravity 宿主自动拉起并注入 ANTIGRAVITY_LS_ADDRESS、ANTIGRAVITY_CSRF_TOKEN、
 *   ANTIGRAVITY_SIDECAR_WEB_PORT、ANTIGRAVITY_SIDECAR_UI_TOKEN。
 * - 同时托管三项职责：
 *   1. CdpBridgeManager：连接本机 Antigravity 桌面端主窗口与蜂群看板，经 Runtime.addBinding 处理翻译；
 *   2. TitleSyncService：经官方 ConversationService 自动翻译开启后新建的英文对话标题；
 *   3. 轻量本地 HTTP 服务：向右侧辅助面板提供脱敏配置、连接测试、模型拉取与翻译诊断日志。
 */
import { timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TranslationCache, TranslationLogStore } from '../../lib/cache.mjs';
import { CdpBridgeManager } from '../../lib/cdp-client.mjs';
import {
  MODULE_CHANNEL_KEYS,
  loadConfig,
  mergeConfigPatch,
  resolveChannelRuntime,
  saveConfigPatch,
  toPublicConfig,
} from '../../lib/config.mjs';
import { ConversationApiClient } from '../../lib/conversation-api.mjs';
import { ensureDir, getDataPaths, readJsonSafe } from '../../lib/paths.mjs';
import { fetchAvailableModels } from '../../lib/providers.mjs';
import { isLoopbackHost } from '../../lib/proxy-fetch.mjs';
import { ThoughtPretranslateService } from '../../lib/thought-pretranslate.mjs';
import { TitleSyncService } from '../../lib/title-sync.mjs';
import { TranslatorService } from '../../lib/translator.mjs';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const UI_HTML_PATH = join(SCRIPT_DIR, 'ui.html');
const LOGO_SVG_PATH = join(SCRIPT_DIR, '..', '..', 'assets', 'logo.svg');
const PKG_VERSION = readJsonSafe(join(SCRIPT_DIR, '..', '..', 'package.json'), {})?.version || '0.1.0';

function safeEqual(a, b) {
  const left = Buffer.from(String(a || ''), 'utf8');
  const right = Buffer.from(String(b || ''), 'utf8');
  return left.length > 0 && left.length === right.length && timingSafeEqual(left, right);
}

function isAllowedLoopbackHostHeader(hostHeader) {
  const raw = String(hostHeader || '').trim();
  if (!raw) return true;
  try {
    const parsed = new URL(`http://${raw}`);
    return isLoopbackHost(parsed.hostname);
  } catch {
    return false;
  }
}

function readBodyJson(req, maxBytes = 256 * 1024) {
  return new Promise((resolvePromise, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        req.destroy(new Error('请求体超过大小限制'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) return resolvePromise({});
      try {
        resolvePromise(JSON.parse(text));
      } catch {
        reject(new Error('请求体不是合法 JSON'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, statusCode, payload) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': body.length,
  });
  res.end(body);
}

function extractRequestToken(req, urlObj) {
  const qToken = urlObj.searchParams.get('token');
  if (qToken) return qToken;
  const headerToken = req.headers['x-sidecar-token'];
  if (typeof headerToken === 'string' && headerToken.trim()) return headerToken.trim();
  const auth = String(req.headers.authorization || '');
  if (auth.startsWith('Bearer ')) return auth.slice(7).trim();
  return '';
}

/**
 * 创建可独立单测的 Sidecar 运行实例。
 */
export function createSidecarRuntime({
  env = process.env,
  apiClient,
  providerImpl,
  fetchModelsImpl = fetchAvailableModels,
  enableCdp = true,
  uiToken = env.ANTIGRAVITY_SIDECAR_UI_TOKEN || '',
} = {}) {
  const paths = getDataPaths(env);
  ensureDir(paths.dataDir);

  const cache = new TranslationCache(paths.cachePath);
  const logs = new TranslationLogStore(paths.logsPath);
  const getConfig = () => loadConfig(paths.configPath, env);

  const translator = new TranslatorService({
    getConfig,
    cache,
    logs,
    providerImpl,
  });

  const convClient = apiClient || new ConversationApiClient({
    address: env.ANTIGRAVITY_LS_ADDRESS,
    csrfToken: env.ANTIGRAVITY_CSRF_TOKEN,
  });

  const titleSync = new TitleSyncService({
    apiClient: convClient,
    translator,
    getConfig,
    statePath: paths.titleStatePath,
  });

  const thoughtPretranslate = new ThoughtPretranslateService({
    getConfig,
    translator,
    env,
  });

  let listeningPort = 0;

  const cdpManager = new CdpBridgeManager({
    getConfig,
    translator,
    onActiveConversation: (cid) => thoughtPretranslate.setActiveConversation(cid),
    getSelfPort: () => listeningPort,
    env,
  });

  const VALID_CHANNELS = new Set(['primary', ...MODULE_CHANNEL_KEYS]);
  const normalizeChannelName = (raw) => (VALID_CHANNELS.has(raw) ? raw : 'primary');

  const normalizedUiToken = String(uiToken || '').trim();
  const hasUiAuth = Boolean(normalizedUiToken);

  function isAuthorized(req, urlObj) {
    if (!hasUiAuth) return false;
    return safeEqual(extractRequestToken(req, urlObj), normalizedUiToken);
  }

  function buildDraftRuntime(channelName, draftPatch) {
    const current = getConfig();
    const merged = draftPatch ? mergeConfigPatch(current, draftPatch) : current;
    return resolveChannelRuntime(merged, channelName);
  }

  const server = createServer(async (req, res) => {
    try {
      if (!isAllowedLoopbackHostHeader(req.headers.host)) {
        sendJson(res, 403, { ok: false, error: 'Forbidden host' });
        return;
      }

      const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
      const pathname = urlObj.pathname;
      const method = String(req.method || 'GET').toUpperCase();

      if (method === 'GET' && pathname === '/health') {
        sendJson(res, 200, { ok: true, version: PKG_VERSION });
        return;
      }

      if (method === 'GET' && pathname === '/logo.svg') {
        if (existsSync(LOGO_SVG_PATH)) {
          const svg = readFileSync(LOGO_SVG_PATH);
          res.writeHead(200, {
            'Content-Type': 'image/svg+xml; charset=utf-8',
            'Cache-Control': 'public, max-age=3600',
            'Content-Length': svg.length,
          });
          res.end(svg);
        } else {
          res.writeHead(404);
          res.end();
        }
        return;
      }

      // 所有页面和管理接口均要求有效 UI Token
      if (!isAuthorized(req, urlObj)) {
        sendJson(res, 401, { ok: false, error: 'Unauthorized: missing or invalid sidecar UI token' });
        return;
      }

      if (method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
        const html = readFileSync(UI_HTML_PATH, 'utf8');
        const body = Buffer.from(html, 'utf8');
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'Content-Length': body.length,
        });
        res.end(body);
        return;
      }

      if (method === 'GET' && pathname === '/api/state') {
        const cfg = getConfig();
        sendJson(res, 200, {
          ok: true,
          version: PKG_VERSION,
          config: toPublicConfig(cfg, env),
          cdp: cdpManager.getStatus(),
          cacheSize: cache.size(),
          conversationApiReady: convClient.isConfigured(),
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/config') {
        const body = await readBodyJson(req);
        const prev = getConfig();
        const next = saveConfigPatch(paths.configPath, body, env);
        translator.clearBackoff();

        if (prev.toggles.title !== next.toggles.title) {
          await titleSync.onToggleChanged(next.toggles.title);
        }
        if (next.toggles.thought && next.toggles.thoughtPretranslate) {
          thoughtPretranslate.tick().catch(() => {});
        }
        if (enableCdp) {
          if (prev.cdpPortOverride !== next.cdpPortOverride) {
            await cdpManager.scanNow();
          }
          await cdpManager.broadcastConfig();
        }

        sendJson(res, 200, {
          ok: true,
          config: toPublicConfig(next, env),
          cdp: cdpManager.getStatus(),
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/test') {
        const body = await readBodyJson(req);
        const channel = normalizeChannelName(body?.channel);
        const draftRuntime = body?.draft ? buildDraftRuntime(channel, body.draft) : null;
        const result = await translator.testChannel(channel, draftRuntime);
        sendJson(res, 200, result);
        return;
      }

      if (method === 'POST' && pathname === '/api/models') {
        const body = await readBodyJson(req);
        const channel = normalizeChannelName(body?.channel);
        const runtime = body?.draft
          ? buildDraftRuntime(channel, body.draft)
          : resolveChannelRuntime(getConfig(), channel);
        const models = await fetchModelsImpl(runtime);
        sendJson(res, 200, { ok: true, models });
        return;
      }

      if (method === 'POST' && pathname === '/api/cdp/reconnect') {
        const status = enableCdp ? await cdpManager.scanNow() : cdpManager.getStatus();
        sendJson(res, 200, { ok: true, cdp: status });
        return;
      }

      if (method === 'GET' && pathname === '/api/logs') {
        const moduleFilter = urlObj.searchParams.get('module') || '';
        const statusFilter = urlObj.searchParams.get('status') || '';
        const limit = Math.min(200, Math.max(10, Number.parseInt(urlObj.searchParams.get('limit') || '80', 10) || 80));
        sendJson(res, 200, {
          ok: true,
          logs: logs.list({ moduleFilter, statusFilter, limit }),
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/logs/clear') {
        logs.clear();
        sendJson(res, 200, { ok: true });
        return;
      }

      if (method === 'POST' && pathname === '/api/cache/clear') {
        cache.clear();
        translator.clearBackoff();
        if (enableCdp) await cdpManager.clearClientCaches();
        sendJson(res, 200, { ok: true, cacheSize: cache.size() });
        return;
      }

      sendJson(res, 404, { ok: false, error: 'Not Found' });
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err?.message || String(err) });
    }
  });

  return {
    server,
    cache,
    logs,
    translator,
    titleSync,
    cdpManager,
    async start(port = Number.parseInt(String(env.ANTIGRAVITY_SIDECAR_WEB_PORT || '0'), 10) || 0) {
      await new Promise((resolvePromise, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', () => {
          server.off('error', reject);
          resolvePromise();
        });
      });

      const addr = server.address();
      listeningPort = typeof addr === 'object' && addr ? addr.port : port;
      const cfg = getConfig();
      if (cfg.toggles.title && convClient.isConfigured()) {
        await titleSync.onToggleChanged(true);
      }
      if (enableCdp) {
        cdpManager.start();
        thoughtPretranslate.start();
      }
      return { port: listeningPort };
    },
    async stop({ restoreDom = true } = {}) {
      titleSync.stop();
      thoughtPretranslate.stop();
      if (enableCdp) {
        await cdpManager.stop({ restoreDom });
      }
      cache.flushSync();
      logs.flushSync();
      await new Promise((resolvePromise) => {
        server.close(() => resolvePromise());
      });
    },
  };
}

function isDirectEntry() {
  if (!process.argv[1]) return false;
  try {
    const a = realpathSync(fileURLToPath(import.meta.url));
    const b = realpathSync(resolve(process.argv[1]));
    return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
  } catch {
    return false;
  }
}

if (isDirectEntry()) {
  const runtime = createSidecarRuntime();
  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    await runtime.stop({ restoreDom: true }).catch(() => {});
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  runtime.start().catch((err) => {
    process.stderr.write(`[agy-inline-translate] 启动失败: ${err?.message || err}\n`);
    process.exit(1);
  });
}
