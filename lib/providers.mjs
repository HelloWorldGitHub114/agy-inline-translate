/**
 * 双类型翻译引擎实现：传统翻译接口（Bing/Google/DeepL/LibreTranslate）+ 大模型接口（OpenAI/Gemini/Anthropic）。
 *
 * 设计缘由：
 * - 所有外部网络请求统一经过 proxyFetch，保证 Windows 系统代理（Clash/v2rayN）与本机 Ollama 均开箱即用。
 * - 传统翻译接口天然低延迟低成本，适合步骤计划、实时焦点、工具标题与新对话标题；
 *   大模型接口通过严格 JSON 协议返回译文，杜绝多余解释与寒暄，适合长段思考过程。
 */
import { getTargetLangMeta } from './config.mjs';
import { proxyFetch } from './proxy-fetch.mjs';

const DEFAULT_TIMEOUT_MS = 18_000;
const BING_SESSION_TTL_MS = 10 * 60 * 1000;
const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

let bingSessionCache = { host: '', ig: '', iid: '', key: '', token: '', seq: 1, fetchedAt: 0 };

function mapLangForBing(code) {
  const lower = String(code || 'zh-Hans').toLowerCase();
  const table = {
    'zh-hans': 'zh-Hans',
    'zh-hant': 'zh-Hant',
    ja: 'ja',
    ko: 'ko',
    es: 'es',
    fr: 'fr',
    de: 'de',
    ru: 'ru',
    'pt-br': 'pt',
  };
  return table[lower] || 'zh-Hans';
}

function mapLangForGoogle(code) {
  const lower = String(code || 'zh-Hans').toLowerCase();
  const table = {
    'zh-hans': 'zh-CN',
    'zh-hant': 'zh-TW',
    ja: 'ja',
    ko: 'ko',
    es: 'es',
    fr: 'fr',
    de: 'de',
    ru: 'ru',
    'pt-br': 'pt',
  };
  return table[lower] || 'zh-CN';
}

function mapLangForDeepL(code) {
  const lower = String(code || 'zh-Hans').toLowerCase();
  const table = {
    'zh-hans': 'ZH-HANS',
    'zh-hant': 'ZH-HANT',
    ja: 'JA',
    ko: 'KO',
    es: 'ES',
    fr: 'FR',
    de: 'DE',
    ru: 'RU',
    'pt-br': 'PT-BR',
  };
  return table[lower] || 'ZH';
}

function mapLangForLibre(code) {
  const lower = String(code || 'zh-Hans').toLowerCase();
  if (lower.startsWith('zh')) return 'zh';
  if (lower.startsWith('pt')) return 'pt';
  return lower.split('-')[0] || 'zh';
}

async function getBingWebSession(runtime, fetchImpl) {
  const now = Date.now();
  if (bingSessionCache.token && now - bingSessionCache.fetchedAt < BING_SESSION_TTL_MS) {
    return bingSessionCache;
  }

  // 优先访问 www.bing.com/translator（自动跟随 302 到地区域名如 cn.bing.com），失败再直连 cn.bing.com
  const entryUrls = ['https://www.bing.com/translator', 'https://cn.bing.com/translator'];
  let lastErr = '';
  for (const entry of entryUrls) {
    try {
      const res = await fetchImpl(entry, {
        method: 'GET',
        headers: { 'User-Agent': BROWSER_UA },
        timeoutMs: 10_000,
        proxyMode: runtime.proxyMode,
        proxyUrl: runtime.proxyUrl,
      });
      if (!res.ok || !res.text) {
        lastErr = `HTTP ${res.status}`;
        continue;
      }
      const ig = res.text.match(/IG:"([A-Z0-9]+)"/i)?.[1] || '';
      const iid = res.text.match(/data-iid="([^"]+)"/i)?.[1] || 'translator.5024';
      const ab = res.text.match(/params_AbusePreventionHelper\s*=\s*\[(\d+),\s*"([^"]+)"/);
      if (ig && ab?.[1] && ab?.[2]) {
        const finalOrigin = new URL(res.url || entry).origin;
        bingSessionCache = {
          host: finalOrigin,
          ig,
          iid,
          key: ab[1],
          token: ab[2],
          seq: 1,
          fetchedAt: now,
        };
        return bingSessionCache;
      }
      lastErr = '未能解析 Bing 页面会话令牌';
    } catch (err) {
      lastErr = err?.message || String(err);
    }
  }
  throw new Error(`初始化 Bing 翻译会话失败: ${lastErr || '未知错误'}`);
}

async function translateSingleBing(text, { targetLang, runtime, fetchImpl }, retried = false) {
  const sess = await getBingWebSession(runtime, fetchImpl);
  const seq = sess.seq++;
  const url = `${sess.host}/ttranslatev3?isVertical=1&IG=${encodeURIComponent(sess.ig)}&IID=${encodeURIComponent(sess.iid)}.${seq}`;
  const body = new URLSearchParams({
    fromLang: 'auto-detect',
    to: mapLangForBing(targetLang),
    text,
    token: sess.token,
    key: sess.key,
  }).toString();

  const res = await fetchImpl(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8',
      'User-Agent': BROWSER_UA,
      Referer: `${sess.host}/translator`,
    },
    body,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    proxyMode: runtime.proxyMode,
    proxyUrl: runtime.proxyUrl,
  });

  if (!res.ok) {
    if (!retried && (res.status === 401 || res.status === 403 || res.status === 429)) {
      bingSessionCache = { host: '', ig: '', iid: '', key: '', token: '', seq: 1, fetchedAt: 0 };
      return translateSingleBing(text, { targetLang, runtime, fetchImpl }, true);
    }
    throw new Error(`Bing 翻译失败 (HTTP ${res.status}): ${res.text.slice(0, 160)}`);
  }

  const data = res.json();
  if (!Array.isArray(data)) {
    if (!retried) {
      bingSessionCache = { host: '', ig: '', iid: '', key: '', token: '', seq: 1, fetchedAt: 0 };
      return translateSingleBing(text, { targetLang, runtime, fetchImpl }, true);
    }
    throw new Error('Bing 翻译返回格式异常');
  }
  return String(data[0]?.translations?.[0]?.text || '').trim();
}

async function translateViaBing(items, opts) {
  const out = {};
  const concurrency = 4;
  let cursor = 0;
  const worker = async () => {
    while (cursor < items.length) {
      const idx = cursor;
      cursor += 1;
      const it = items[idx];
      const tr = await translateSingleBing(it.masked, opts);
      if (tr) out[it.id] = tr;
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => worker()));
  return out;
}

async function translateSingleGoogle(text, { targetLang, runtime, fetchImpl }) {
  const tl = encodeURIComponent(mapLangForGoogle(targetLang));
  const q = encodeURIComponent(text);
  const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=${tl}&dt=t&q=${q}`;
  const res = await fetchImpl(url, {
    method: 'GET',
    headers: { 'User-Agent': 'Mozilla/5.0' },
    timeoutMs: DEFAULT_TIMEOUT_MS,
    proxyMode: runtime.proxyMode,
    proxyUrl: runtime.proxyUrl,
  });
  if (!res.ok) {
    throw new Error(`Google 翻译失败 (HTTP ${res.status}): ${res.text.slice(0, 160)}`);
  }
  const data = res.json();
  if (!Array.isArray(data) || !Array.isArray(data[0])) {
    throw new Error('Google 翻译返回格式异常');
  }
  return data[0].map((seg) => (Array.isArray(seg) ? String(seg[0] || '') : '')).join('').trim();
}

async function translateViaGoogle(items, opts) {
  const out = {};
  // 适度并发（每次最多 4 条），避免触发免费端点频控
  const concurrency = 4;
  let cursor = 0;
  const worker = async () => {
    while (cursor < items.length) {
      const idx = cursor;
      cursor += 1;
      const it = items[idx];
      const tr = await translateSingleGoogle(it.masked, opts);
      if (tr) out[it.id] = tr;
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => worker()));
  return out;
}

async function translateViaDeepL(items, { targetLang, runtime, fetchImpl }) {
  const endpoint = String(runtime.baseUrl || 'https://api-free.deepl.com/v2/translate').trim();
  const isOfficial = /api(?:-free)?\.deepl\.com/i.test(endpoint);
  const tl = mapLangForDeepL(targetLang);

  if (isOfficial) {
    const headers = { 'Content-Type': 'application/json; charset=utf-8' };
    if (runtime.apiKey) headers.Authorization = `DeepL-Auth-Key ${runtime.apiKey}`;
    const res = await fetchImpl(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        text: items.map((it) => it.masked),
        target_lang: tl,
      }),
      timeoutMs: DEFAULT_TIMEOUT_MS,
      proxyMode: runtime.proxyMode,
      proxyUrl: runtime.proxyUrl,
    });
    if (!res.ok) throw new Error(`DeepL 请求失败 (HTTP ${res.status}): ${res.text.slice(0, 160)}`);
    const data = res.json();
    const list = Array.isArray(data?.translations) ? data.translations : [];
    const out = {};
    for (let i = 0; i < items.length; i += 1) {
      const tr = list[i]?.text;
      if (typeof tr === 'string' && tr.trim()) out[items[i].id] = tr.trim();
    }
    return out;
  }

  // DeepLX 兼容接口（逐条 POST { text, source_lang: 'AUTO', target_lang }）
  const out = {};
  const headers = { 'Content-Type': 'application/json; charset=utf-8' };
  if (runtime.apiKey) headers.Authorization = `Bearer ${runtime.apiKey}`;
  for (const it of items) {
    const res = await fetchImpl(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({ text: it.masked, source_lang: 'AUTO', target_lang: tl.replace(/-HANS|-HANT/, '') }),
      timeoutMs: DEFAULT_TIMEOUT_MS,
      proxyMode: runtime.proxyMode,
      proxyUrl: runtime.proxyUrl,
    });
    if (!res.ok) throw new Error(`DeepLX 请求失败 (HTTP ${res.status}): ${res.text.slice(0, 160)}`);
    const data = res.json();
    const tr = data?.data || data?.translations?.[0]?.text || data?.translatedText || '';
    if (typeof tr === 'string' && tr.trim()) out[it.id] = tr.trim();
  }
  return out;
}

async function translateViaLibre(items, { targetLang, runtime, fetchImpl }) {
  const endpoint = String(runtime.baseUrl || 'http://127.0.0.1:5000/translate').trim();
  const target = mapLangForLibre(targetLang);
  const out = {};
  for (const it of items) {
    const body = { q: it.masked, source: 'auto', target, format: 'text' };
    if (runtime.apiKey) body.api_key = runtime.apiKey;
    const res = await fetchImpl(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify(body),
      timeoutMs: DEFAULT_TIMEOUT_MS,
      proxyMode: runtime.proxyMode,
      proxyUrl: runtime.proxyUrl,
    });
    if (!res.ok) throw new Error(`LibreTranslate 请求失败 (HTTP ${res.status}): ${res.text.slice(0, 160)}`);
    const data = res.json();
    const tr = data?.translatedText;
    if (typeof tr === 'string' && tr.trim()) out[it.id] = tr.trim();
  }
  return out;
}

function buildLlmPrompts(items, { targetLang, kind }) {
  const langMeta = getTargetLangMeta(targetLang);
  const kindHints = {
    title: 'These are short IDE conversation titles. Keep each translation concise and natural.',
    step_plan: 'These are concise engineering checklist step items. Keep each translation crisp and imperative.',
    focus: 'These are short real-time agent status labels (e.g. searching/reading/analyzing). Keep them brief.',
    thought: 'These are paragraphs from an AI coding agent thinking trace. Translate faithfully into clear, natural technical prose.',
    tool_title: 'These are short tool action summaries. Keep them concise.',
    swarm: 'These are multi-agent Swarm board titles, goals, statuses, and collaboration messages.',
  };
  const hint = kindHints[kind] || 'Translate accurately for a software engineering IDE UI.';

  const system = [
    `You are a precise technical translator for an AI coding IDE. Translate every item into ${langMeta.enName} (${langMeta.code}).`,
    hint,
    'Rules:',
    '1. Keep all placeholders like ⟪T0⟫, ⟪T1⟫ completely intact and in the right grammatical position.',
    '2. Keep code identifiers, API names, model names, and acronyms (API, JSON, CDP, DOM, SQL, MCP, Git, etc.) accurate and natural.',
    '3. Return ONLY valid JSON matching {"items":[{"id":"...","t":"..."}]} with no markdown fences or extra commentary.',
  ].join('\n');

  const user = JSON.stringify({
    items: items.map((it) => ({ id: it.id, text: it.masked })),
  });
  return { system, user };
}

export function parseLlmBatchResponse(rawText, items) {
  let clean = String(rawText || '').trim();
  clean = clean.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();

  const tryParse = (str) => {
    try { return JSON.parse(str); } catch { return null; }
  };

  let parsed = tryParse(clean);
  if (!parsed) {
    const start = clean.indexOf('{');
    const end = clean.lastIndexOf('}');
    if (start >= 0 && end > start) parsed = tryParse(clean.slice(start, end + 1));
  }

  const out = {};
  if (parsed && Array.isArray(parsed.items)) {
    for (const row of parsed.items) {
      const id = String(row?.id || '');
      const text = String(row?.t ?? row?.text ?? row?.translation ?? '').trim();
      if (id && text) out[id] = text;
    }
    return out;
  }

  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    for (const it of items) {
      const val = parsed[it.id];
      if (typeof val === 'string' && val.trim()) out[it.id] = val.trim();
    }
    if (Object.keys(out).length > 0) return out;
  }

  // 单条翻译时兼容模型直接输出纯文本
  if (items.length === 1 && clean && !clean.startsWith('{') && !clean.startsWith('[')) {
    out[items[0].id] = clean.replace(/^["']|["']$/g, '').trim();
  }
  return out;
}

function normalizeOpenAIEndpoint(rawBaseUrl, suffixPath) {
  const base = String(rawBaseUrl || 'https://api.openai.com/v1').trim().replace(/\/+$/, '');
  if (suffixPath === '/chat/completions' && base.endsWith('/chat/completions')) return base;
  if (suffixPath === '/models' && base.endsWith('/models')) return base;
  return `${base}${suffixPath}`;
}

async function translateViaOpenAI(items, { targetLang, kind, runtime, fetchImpl }) {
  const endpoint = normalizeOpenAIEndpoint(runtime.baseUrl, '/chat/completions');
  const { system, user } = buildLlmPrompts(items, { targetLang, kind });
  const headers = { 'Content-Type': 'application/json; charset=utf-8' };
  if (runtime.apiKey) headers.Authorization = `Bearer ${runtime.apiKey}`;

  const res = await fetchImpl(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model: runtime.model || 'deepseek-chat',
      temperature: 0.1,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
    }),
    timeoutMs: 28_000,
    proxyMode: runtime.proxyMode,
    proxyUrl: runtime.proxyUrl,
  });

  if (!res.ok) {
    throw new Error(`OpenAI 兼容接口失败 (HTTP ${res.status}): ${res.text.slice(0, 200)}`);
  }
  const data = res.json();
  const content = data?.choices?.[0]?.message?.content || '';
  const out = parseLlmBatchResponse(content, items);
  if (Object.keys(out).length === 0) {
    throw new Error('模型未返回可解析的翻译结果');
  }
  return out;
}

async function translateViaGemini(items, { targetLang, kind, runtime, fetchImpl }) {
  const base = String(runtime.baseUrl || 'https://generativelanguage.googleapis.com').trim().replace(/\/+$/, '');
  const model = encodeURIComponent(runtime.model || 'gemini-2.5-flash-lite');
  const endpoint = `${base}/v1beta/models/${model}:generateContent`;
  const { system, user } = buildLlmPrompts(items, { targetLang, kind });

  const res = await fetchImpl(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'x-goog-api-key': runtime.apiKey || '',
    },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: system }] },
      contents: [{ role: 'user', parts: [{ text: user }] }],
      generationConfig: {
        temperature: 0.1,
        responseMimeType: 'application/json',
      },
    }),
    timeoutMs: 28_000,
    proxyMode: runtime.proxyMode,
    proxyUrl: runtime.proxyUrl,
  });

  if (!res.ok) {
    throw new Error(`Gemini API 失败 (HTTP ${res.status}): ${res.text.slice(0, 200)}`);
  }
  const data = res.json();
  const parts = data?.candidates?.[0]?.content?.parts || [];
  const content = parts.map((p) => p?.text || '').join('');
  const out = parseLlmBatchResponse(content, items);
  if (Object.keys(out).length === 0) {
    throw new Error('Gemini 未返回可解析的翻译结果');
  }
  return out;
}

async function translateViaAnthropic(items, { targetLang, kind, runtime, fetchImpl }) {
  const base = String(runtime.baseUrl || 'https://api.anthropic.com').trim().replace(/\/+$/, '');
  const endpoint = base.endsWith('/v1/messages') ? base : `${base}/v1/messages`;
  const { system, user } = buildLlmPrompts(items, { targetLang, kind });

  const res = await fetchImpl(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'x-api-key': runtime.apiKey || '',
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model: runtime.model || 'claude-haiku-4-5',
      max_tokens: 2048,
      temperature: 0.1,
      system,
      messages: [{ role: 'user', content: user }],
    }),
    timeoutMs: 28_000,
    proxyMode: runtime.proxyMode,
    proxyUrl: runtime.proxyUrl,
  });

  if (!res.ok) {
    throw new Error(`Anthropic API 失败 (HTTP ${res.status}): ${res.text.slice(0, 200)}`);
  }
  const data = res.json();
  const blocks = Array.isArray(data?.content) ? data.content : [];
  const content = blocks.filter((b) => b?.type === 'text').map((b) => b.text).join('');
  const out = parseLlmBatchResponse(content, items);
  if (Object.keys(out).length === 0) {
    throw new Error('Anthropic 未返回可解析的翻译结果');
  }
  return out;
}

/**
 * 统一调用底层提供商执行一批文本翻译。
 */
export async function translateBatchWithProvider(items, { targetLang, kind = 'general', runtime, fetchImpl = proxyFetch }) {
  if (!items.length) return {};
  switch (runtime.provider) {
    case 'bing':
      return translateViaBing(items, { targetLang, runtime, fetchImpl });
    case 'google':
      return translateViaGoogle(items, { targetLang, runtime, fetchImpl });
    case 'deepl':
      return translateViaDeepL(items, { targetLang, runtime, fetchImpl });
    case 'libretranslate':
      return translateViaLibre(items, { targetLang, runtime, fetchImpl });
    case 'openai':
      return translateViaOpenAI(items, { targetLang, kind, runtime, fetchImpl });
    case 'gemini':
      return translateViaGemini(items, { targetLang, kind, runtime, fetchImpl });
    case 'anthropic':
      return translateViaAnthropic(items, { targetLang, kind, runtime, fetchImpl });
    default:
      throw new Error(`不支持的翻译接口: ${runtime.provider}`);
  }
}

/**
 * 拉取远程模型列表（用于 OpenAI 兼容接口与 Gemini API）。
 */
export async function fetchAvailableModels(runtime, { fetchImpl = proxyFetch } = {}) {
  if (runtime.provider === 'openai') {
    const endpoint = normalizeOpenAIEndpoint(runtime.baseUrl, '/models');
    const headers = {};
    if (runtime.apiKey) headers.Authorization = `Bearer ${runtime.apiKey}`;
    const res = await fetchImpl(endpoint, {
      method: 'GET',
      headers,
      timeoutMs: 12_000,
      proxyMode: runtime.proxyMode,
      proxyUrl: runtime.proxyUrl,
    });
    if (!res.ok) throw new Error(`拉取模型列表失败 (HTTP ${res.status}): ${res.text.slice(0, 160)}`);
    const data = res.json();
    const list = Array.isArray(data?.data) ? data.data : (Array.isArray(data?.models) ? data.models : []);
    return list
      .map((m) => String(m?.id || m?.name || '').trim())
      .filter(Boolean)
      .sort((a, b) => a.localeCompare(b));
  }

  if (runtime.provider === 'gemini') {
    const base = String(runtime.baseUrl || 'https://generativelanguage.googleapis.com').trim().replace(/\/+$/, '');
    const res = await fetchImpl(`${base}/v1beta/models`, {
      method: 'GET',
      headers: { 'x-goog-api-key': runtime.apiKey || '' },
      timeoutMs: 12_000,
      proxyMode: runtime.proxyMode,
      proxyUrl: runtime.proxyUrl,
    });
    if (!res.ok) throw new Error(`拉取 Gemini 模型列表失败 (HTTP ${res.status}): ${res.text.slice(0, 160)}`);
    const data = res.json();
    const list = Array.isArray(data?.models) ? data.models : [];
    return list
      .filter((m) => Array.isArray(m?.supportedGenerationMethods) && m.supportedGenerationMethods.includes('generateContent'))
      .map((m) => String(m.name || '').replace(/^models\//, ''))
      .filter(Boolean)
      .sort((a, b) => a.localeCompare(b));
  }

  return [];
}

export function resetBingTokenCacheForTests() {
  bingSessionCache = { host: '', ig: '', iid: '', key: '', token: '', seq: 1, fetchedAt: 0 };
}
