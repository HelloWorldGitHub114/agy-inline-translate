/**
 * 零外部依赖的代理感知 HTTP/HTTPS 请求模块。
 *
 * 设计缘由：
 * - Node.js 原生 fetch 默认不读取 Windows 系统代理注册表（Clash / v2rayN 等代理工具写入的位置），
 *   访问 Google 翻译、Gemini 或海外大模型接口时容易直连超时。
 * - 支持三种代理模式：auto（环境变量 -> Windows 注册表 -> 直连）、direct、custom。
 * - 自动绕过回环地址（127.0.0.1 / localhost / ::1）与 NO_PROXY，避免本机 Ollama / 本地服务被误代理。
 */
import { execFile } from 'node:child_process';
import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const WIN_REG_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
const WIN_PROXY_TTL_MS = 30_000;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

let winProxyCache = { fetchedAt: 0, value: null };
let systemCaInitialized = false;

/**
 * 在支持 tls.setDefaultCACertificates 的 Node.js 运行时上自动合并操作系统根证书，
 * 避免系统代理或企业证书环境触发 unable to verify the first certificate。
 */
function ensureSystemCaLoaded() {
  if (systemCaInitialized) return;
  systemCaInitialized = true;
  try {
    if (typeof tls.setDefaultCACertificates === 'function' && typeof tls.getCACertificates === 'function') {
      const def = tls.getCACertificates('default') || [];
      const sys = tls.getCACertificates('system') || [];
      if (sys.length > 0) {
        tls.setDefaultCACertificates([...def, ...sys]);
      }
    }
  } catch {
    // 旧版运行时或受限环境自动沿用内置 CA
  }
}

ensureSystemCaLoaded();

export function isLoopbackHost(rawHost) {
  const host = String(rawHost || '').trim().replace(/^\[|\]$/g, '').toLowerCase();
  return (
    host === 'localhost'
    || host === '::1'
    || host === '0.0.0.0'
    || host.endsWith('.localhost')
    || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)
  );
}

function normalizeProxyUrl(raw) {
  let s = String(raw || '').trim();
  if (!s) return null;
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(s)) s = `http://${s}`;
  try {
    const parsed = new URL(s);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed;
  } catch {
    return null;
  }
}

export function parseWindowsProxyServer(rawServer, targetProtocol = 'https:') {
  const raw = String(rawServer || '').trim();
  if (!raw) return null;
  if (!raw.includes('=')) return normalizeProxyUrl(raw);

  const map = {};
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    map[part.slice(0, idx).trim().toLowerCase()] = part.slice(idx + 1).trim();
  }
  const preferred = targetProtocol === 'https:' ? (map.https || map.http) : (map.http || map.https);
  return normalizeProxyUrl(preferred);
}

export function matchesNoProxy(urlObj, rawNoProxy) {
  const host = String(urlObj.hostname || '').replace(/^\[|\]$/g, '').toLowerCase();
  if (isLoopbackHost(host)) return true;
  const raw = String(rawNoProxy || '').trim();
  if (!raw) return false;

  for (const part of raw.split(/[,;]/)) {
    const token = part.trim().toLowerCase();
    if (!token) continue;
    if (token === '*') return true;
    if (token === '<local>') {
      if (!host.includes('.')) return true;
      continue;
    }
    const clean = token.replace(/:\d+$/, '').replace(/^\*\./, '.');
    const base = clean.startsWith('.') ? clean.slice(1) : clean;
    if (!base) continue;
    if (host === base || host.endsWith(`.${base}`)) return true;
  }
  return false;
}

async function readWindowsSystemProxy(targetProtocol) {
  if (process.platform !== 'win32') return { proxy: null, override: '' };
  const now = Date.now();
  if (winProxyCache.value && now - winProxyCache.fetchedAt < WIN_PROXY_TTL_MS) {
    return {
      proxy: parseWindowsProxyServer(winProxyCache.value.server, targetProtocol),
      override: winProxyCache.value.override,
    };
  }
  try {
    const { stdout } = await execFileAsync('reg.exe', ['query', WIN_REG_KEY], {
      timeout: 1500,
      windowsHide: true,
    });
    const enabledMatch = stdout.match(/ProxyEnable\s+REG_DWORD\s+0x([0-9a-f]+)/i);
    const enabled = enabledMatch ? Number.parseInt(enabledMatch[1], 16) === 1 : false;
    const serverMatch = stdout.match(/ProxyServer\s+REG_SZ\s+([^\r\n]+)/i);
    const overrideMatch = stdout.match(/ProxyOverride\s+REG_SZ\s+([^\r\n]+)/i);
    winProxyCache = {
      fetchedAt: now,
      value: {
        server: enabled && serverMatch ? serverMatch[1].trim() : '',
        override: overrideMatch ? overrideMatch[1].trim() : '',
      },
    };
  } catch {
    winProxyCache = { fetchedAt: now, value: { server: '', override: '' } };
  }
  return {
    proxy: parseWindowsProxyServer(winProxyCache.value.server, targetProtocol),
    override: winProxyCache.value.override,
  };
}

export async function resolveProxyForUrl(targetUrl, { proxyMode = 'auto', proxyUrl = '', env = process.env } = {}) {
  const urlObj = targetUrl instanceof URL ? targetUrl : new URL(String(targetUrl));
  if (isLoopbackHost(urlObj.hostname)) return null;
  if (proxyMode === 'direct') return null;

  if (proxyMode === 'custom') {
    const parsed = normalizeProxyUrl(proxyUrl);
    if (!parsed) throw new Error(`自定义代理地址无效: ${String(proxyUrl || '').trim() || '(空)'}`);
    return parsed;
  }

  const envNoProxy = env.NO_PROXY || env.no_proxy || '';
  if (matchesNoProxy(urlObj, envNoProxy)) return null;

  const envProxyRaw = urlObj.protocol === 'https:'
    ? (env.HTTPS_PROXY || env.https_proxy || env.ALL_PROXY || env.all_proxy || env.HTTP_PROXY || env.http_proxy || '')
    : (env.HTTP_PROXY || env.http_proxy || env.ALL_PROXY || env.all_proxy || '');
  const envProxy = normalizeProxyUrl(envProxyRaw);
  if (envProxy) return envProxy;

  const win = await readWindowsSystemProxy(urlObj.protocol);
  if (win.proxy && !matchesNoProxy(urlObj, win.override)) return win.proxy;
  return null;
}

function buildProxyAuthHeader(proxyUrlObj) {
  if (!proxyUrlObj.username && !proxyUrlObj.password) return null;
  const cred = `${decodeURIComponent(proxyUrlObj.username)}:${decodeURIComponent(proxyUrlObj.password)}`;
  return `Basic ${Buffer.from(cred, 'utf8').toString('base64')}`;
}

function connectViaHttpProxy(proxyUrlObj, targetUrlObj, timeoutMs) {
  const proxyIsHttps = proxyUrlObj.protocol === 'https:';
  const proxyPort = Number(proxyUrlObj.port) || (proxyIsHttps ? 443 : 80);
  const targetPort = Number(targetUrlObj.port) || 443;
  const targetHostHeader = targetUrlObj.hostname.includes(':')
    ? `[${targetUrlObj.hostname}]:${targetPort}`
    : `${targetUrlObj.hostname}:${targetPort}`;

  const headers = { Host: targetHostHeader };
  const auth = buildProxyAuthHeader(proxyUrlObj);
  if (auth) headers['Proxy-Authorization'] = auth;

  return new Promise((resolvePromise, reject) => {
    const mod = proxyIsHttps ? https : http;
    let settled = false;
    const finish = (fn, val) => {
      if (settled) return;
      settled = true;
      fn(val);
    };

    const req = mod.request({
      hostname: proxyUrlObj.hostname,
      port: proxyPort,
      method: 'CONNECT',
      path: targetHostHeader,
      headers,
      timeout: timeoutMs,
    });

    req.on('connect', (res, socket, head) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        finish(reject, new Error(`代理 CONNECT 隧道建立失败 (HTTP ${res.statusCode})`));
        return;
      }
      if (head && head.length) socket.unshift(head);
      const tlsSocket = tls.connect({
        socket,
        servername: targetUrlObj.hostname.replace(/^\[|\]$/g, ''),
      });
      tlsSocket.once('secureConnect', () => finish(resolvePromise, tlsSocket));
      tlsSocket.once('error', (err) => finish(reject, err));
    });

    req.on('timeout', () => {
      req.destroy(new Error(`连接代理超时 (${timeoutMs}ms)`));
    });
    req.on('error', (err) => finish(reject, err));
    req.end();
  });
}

function sendHttpRequest({ urlObj, proxyUrlObj, method, headers, bodyBuf, timeoutMs }) {
  return new Promise((resolvePromise, reject) => {
    let settled = false;
    let deadlineTimer = null;
    let req = null;

    const finish = (fn, val) => {
      if (settled) return;
      settled = true;
      if (deadlineTimer) {
        clearTimeout(deadlineTimer);
        deadlineTimer = null;
      }
      fn(val);
    };

    const start = async () => {
      const isHttps = urlObj.protocol === 'https:';
      const reqHeaders = { ...headers };
      if (bodyBuf && bodyBuf.length > 0 && !('Content-Length' in reqHeaders) && !('content-length' in reqHeaders)) {
        reqHeaders['Content-Length'] = String(bodyBuf.length);
      }

      let transport = isHttps ? https : http;
      let options;

      if (proxyUrlObj && isHttps) {
        const tlsSocket = await connectViaHttpProxy(proxyUrlObj, urlObj, timeoutMs);
        options = {
          hostname: urlObj.hostname.replace(/^\[|\]$/g, ''),
          port: Number(urlObj.port) || 443,
          path: `${urlObj.pathname}${urlObj.search}`,
          method,
          headers: reqHeaders,
          createConnection: () => tlsSocket,
          agent: false,
        };
      } else if (proxyUrlObj && !isHttps) {
        const proxyIsHttps = proxyUrlObj.protocol === 'https:';
        transport = proxyIsHttps ? https : http;
        const auth = buildProxyAuthHeader(proxyUrlObj);
        if (auth) reqHeaders['Proxy-Authorization'] = auth;
        reqHeaders.Host = urlObj.host;
        options = {
          hostname: proxyUrlObj.hostname.replace(/^\[|\]$/g, ''),
          port: Number(proxyUrlObj.port) || (proxyIsHttps ? 443 : 80),
          path: urlObj.href,
          method,
          headers: reqHeaders,
          agent: false,
        };
      } else {
        options = {
          hostname: urlObj.hostname.replace(/^\[|\]$/g, ''),
          port: Number(urlObj.port) || (isHttps ? 443 : 80),
          path: `${urlObj.pathname}${urlObj.search}`,
          method,
          headers: reqHeaders,
        };
      }

      req = transport.request(options, (res) => {
        const chunks = [];
        let totalBytes = 0;
        res.on('data', (chunk) => {
          totalBytes += chunk.length;
          if (totalBytes > MAX_RESPONSE_BYTES) {
            res.destroy();
            finish(reject, new Error('响应体积超过安全上限'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          finish(resolvePromise, {
            ok: res.statusCode >= 200 && res.statusCode < 300,
            status: res.statusCode || 0,
            headers: res.headers || {},
            text,
          });
        });
        res.on('error', (err) => finish(reject, err));
      });

      req.on('error', (err) => finish(reject, err));
      req.setTimeout(timeoutMs, () => {
        req.destroy(new Error(`请求超时 (${timeoutMs}ms)`));
      });
      if (bodyBuf && bodyBuf.length > 0) req.write(bodyBuf);
      req.end();
    };

    deadlineTimer = setTimeout(() => {
      if (req) req.destroy(new Error(`请求超时 (${timeoutMs}ms)`));
      finish(reject, new Error(`请求超时 (${timeoutMs}ms)`));
    }, timeoutMs + 500);

    start().catch((err) => finish(reject, err));
  });
}

/**
 * 发起代理感知的 HTTP/HTTPS 请求，返回 { ok, status, headers, text, json() }。
 */
export async function proxyFetch(targetUrl, {
  method = 'GET',
  headers = {},
  body = null,
  timeoutMs = 15_000,
  proxyMode = 'auto',
  proxyUrl = '',
  env = process.env,
  maxRedirects = 3,
} = {}) {
  let currentUrl = targetUrl instanceof URL ? targetUrl : new URL(String(targetUrl));
  const upperMethod = String(method || 'GET').toUpperCase();
  const bodyBuf = body == null
    ? null
    : (Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8'));

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const proxyUrlObj = await resolveProxyForUrl(currentUrl, { proxyMode, proxyUrl, env });
    const res = await sendHttpRequest({
      urlObj: currentUrl,
      proxyUrlObj,
      method: upperMethod,
      headers,
      bodyBuf,
      timeoutMs,
    });

    const loc = res.headers?.location;
    if (loc && [301, 302, 303, 307, 308].includes(res.status) && upperMethod === 'GET' && hop < maxRedirects) {
      currentUrl = new URL(String(loc), currentUrl);
      continue;
    }

    return {
      ok: res.ok,
      status: res.status,
      headers: res.headers,
      url: currentUrl.href,
      text: res.text,
      json() {
        return res.text ? JSON.parse(res.text) : null;
      },
    };
  }
  throw new Error('重定向次数过多');
}
