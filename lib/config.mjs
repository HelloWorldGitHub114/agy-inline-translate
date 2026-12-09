/**
 * 插件配置管理与凭据安全隔离。
 *
 * 设计缘由：
 * - 支持双类型翻译源：传统翻译接口（免 Key Bing/Google、DeepL/DeepLX、LibreTranslate）
 *   与大模型接口（OpenAI 兼容含常用预设、Google Gemini、Anthropic）。
 * - 支持全 5 模块独立分流（title / stepPlan / focus / thought / swarm），全部默认 inherit 跟随主引擎，
 *   用户可按需把任意模块单独指定为更快的免 Key 接口或更地道的大模型接口。
 * - 所有 API Key 均严格绑定到 `provider|scheme://host[:port]`，切换 Base URL 绝不跨站复用旧密钥。
 */
import { detectSiblingPlugins, readJsonSafe, writeJsonAtomic } from './paths.mjs';

export const ENGINE_MODES = Object.freeze([
  'bing',
  'google',
  'deepl',
  'libretranslate',
  'openai',
  'gemini',
  'anthropic',
]);

export const MODULE_CHANNEL_KEYS = Object.freeze([
  'title',
  'stepPlan',
  'focus',
  'thought',
  'swarm',
]);

export const OVERRIDE_ENGINE_MODES = Object.freeze(['inherit', ...ENGINE_MODES]);

export const TARGET_LANGUAGES = Object.freeze([
  { code: 'zh-Hans', label: '简体中文', enName: 'Simplified Chinese' },
  { code: 'zh-Hant', label: '繁體中文', enName: 'Traditional Chinese' },
  { code: 'ja', label: '日本語', enName: 'Japanese' },
  { code: 'ko', label: '한국어', enName: 'Korean' },
  { code: 'es', label: 'Español', enName: 'Spanish' },
  { code: 'fr', label: 'Français', enName: 'French' },
  { code: 'de', label: 'Deutsch', enName: 'German' },
  { code: 'ru', label: 'Русский', enName: 'Russian' },
  { code: 'pt-BR', label: 'Português (BR)', enName: 'Brazilian Portuguese' },
]);

export const OPENAI_PRESETS = Object.freeze([
  { id: 'deepseek', label: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', defaultModel: 'deepseek-chat' },
  { id: 'siliconflow', label: 'SiliconFlow', baseUrl: 'https://api.siliconflow.cn/v1', defaultModel: 'Qwen/Qwen2.5-7B-Instruct' },
  { id: 'dashscope', label: 'DashScope (百炼)', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', defaultModel: 'qwen-turbo' },
  { id: 'zhipu', label: '智谱 GLM', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', defaultModel: 'glm-4-flash' },
  { id: 'moonshot', label: 'Moonshot', baseUrl: 'https://api.moonshot.cn/v1', defaultModel: 'moonshot-v1-8k' },
  { id: 'openrouter', label: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', defaultModel: 'google/gemini-2.5-flash-lite' },
  { id: 'openai', label: 'OpenAI', baseUrl: 'https://api.openai.com/v1', defaultModel: 'gpt-4.1-mini' },
  { id: 'groq', label: 'Groq', baseUrl: 'https://api.groq.com/openai/v1', defaultModel: 'llama-3.3-70b-versatile' },
  { id: 'ollama', label: 'Ollama (本地)', baseUrl: 'http://127.0.0.1:11434/v1', defaultModel: 'qwen2.5:7b' },
]);

export const PROVIDER_SPECS = Object.freeze([
  {
    id: 'bing',
    group: 'translator',
    name: 'Bing 翻译（免 Key）',
    desc: '微软网页翻译通道，国内直连稳定、延迟低，装上即可用。',
    defaultBaseUrl: 'https://www.bing.com',
    defaultModel: '',
    requiresApiKey: false,
    supportsBaseUrl: false,
    supportsModel: false,
    supportsModelFetch: false,
  },
  {
    id: 'google',
    group: 'translator',
    name: 'Google 翻译（免 Key）',
    desc: '谷歌免费翻译通道，自动适配系统代理与系统证书，速度极快。',
    defaultBaseUrl: 'https://translate.googleapis.com',
    defaultModel: '',
    requiresApiKey: false,
    supportsBaseUrl: false,
    supportsModel: false,
    supportsModelFetch: false,
  },
  {
    id: 'deepl',
    group: 'translator',
    name: 'DeepL / DeepLX',
    desc: '支持 DeepL 官方 Free/Pro API，以及自建 DeepLX 接口（填自定义地址即可）。',
    defaultBaseUrl: 'https://api-free.deepl.com/v2/translate',
    defaultModel: '',
    requiresApiKey: false,
    keyOptionalHint: '官方 DeepL 需填 API Key；自建 DeepLX 可留空或填令牌',
    supportsBaseUrl: true,
    supportsModel: false,
    supportsModelFetch: false,
  },
  {
    id: 'libretranslate',
    group: 'translator',
    name: 'LibreTranslate（自建/兼容）',
    desc: '开源自建翻译接口，适合本地隐私部署。',
    defaultBaseUrl: 'http://127.0.0.1:5000/translate',
    defaultModel: '',
    requiresApiKey: false,
    keyOptionalHint: '若服务端启用鉴权可填写 API Key',
    supportsBaseUrl: true,
    supportsModel: false,
    supportsModelFetch: false,
  },
  {
    id: 'openai',
    group: 'llm',
    name: 'OpenAI 兼容大模型',
    desc: '支持 DeepSeek / 硅基流动 / 百炼 / 智谱 / OpenRouter / Ollama 等，长段思考更地道。',
    defaultBaseUrl: 'https://api.deepseek.com/v1',
    defaultModel: 'deepseek-chat',
    requiresApiKey: true,
    keyOptionalHint: '本机 Ollama 可留空',
    supportsBaseUrl: true,
    supportsModel: true,
    supportsModelFetch: true,
    presets: OPENAI_PRESETS,
  },
  {
    id: 'gemini',
    group: 'llm',
    name: 'Google Gemini API',
    desc: '直连 Gemini 官方接口，推荐使用轻量快模降低等待时间。',
    defaultBaseUrl: 'https://generativelanguage.googleapis.com',
    defaultModel: 'gemini-2.5-flash-lite',
    requiresApiKey: true,
    supportsBaseUrl: true,
    supportsModel: true,
    supportsModelFetch: true,
    recommendedModels: ['gemini-2.5-flash-lite', 'gemini-2.5-flash', 'gemini-2.0-flash'],
  },
  {
    id: 'anthropic',
    group: 'llm',
    name: 'Anthropic Claude API',
    desc: '支持 Anthropic 官方或兼容接口。',
    defaultBaseUrl: 'https://api.anthropic.com',
    defaultModel: 'claude-haiku-4-5',
    requiresApiKey: true,
    supportsBaseUrl: true,
    supportsModel: true,
    supportsModelFetch: false,
    recommendedModels: ['claude-haiku-4-5', 'claude-sonnet-4-5'],
  },
]);

export function getProviderSpec(id) {
  return PROVIDER_SPECS.find((p) => p.id === id) || PROVIDER_SPECS[0];
}

export function normalizeTargetLang(raw) {
  const clean = String(raw || '').trim();
  const found = TARGET_LANGUAGES.find((x) => x.code.toLowerCase() === clean.toLowerCase());
  return found ? found.code : 'zh-Hans';
}

export function getTargetLangMeta(code) {
  const norm = normalizeTargetLang(code);
  return TARGET_LANGUAGES.find((x) => x.code === norm) || TARGET_LANGUAGES[0];
}

export function normalizeOriginSlot(provider, rawBaseUrl = '') {
  const spec = getProviderSpec(provider);
  const effectiveUrl = String(rawBaseUrl || '').trim() || spec.defaultBaseUrl;
  if (!effectiveUrl) return '';
  try {
    const parsed = new URL(effectiveUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return `${spec.id}|${parsed.protocol}//${parsed.host.toLowerCase()}`;
  } catch {
    return '';
  }
}

export function maskApiKey(key) {
  const clean = String(key || '').trim();
  if (!clean) return '';
  if (clean.length <= 8) return '••••••••';
  return `${clean.slice(0, 4)}••••${clean.slice(-4)}`;
}

function defaultOverrideChannels() {
  const out = {};
  for (const key of MODULE_CHANNEL_KEYS) {
    out[key] = { provider: 'inherit', baseUrl: '', model: '' };
  }
  return out;
}

export function createDefaultConfig(env = process.env) {
  const siblings = detectSiblingPlugins(env);
  return {
    schemaVersion: 2,
    targetLang: 'zh-Hans',
    toggles: {
      title: !siblings.hasSmartTitle,
      stepPlan: true,
      focus: true,
      thought: true,
      thoughtPretranslate: true,
      swarm: true,
    },
    titleEnabledAt: !siblings.hasSmartTitle ? new Date().toISOString() : '',
    primary: {
      provider: 'bing',
      baseUrl: '',
      model: '',
    },
    channels: defaultOverrideChannels(),
    providerProfiles: {
      openai: { baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
      gemini: { baseUrl: 'https://generativelanguage.googleapis.com', model: 'gemini-2.5-flash-lite' },
      anthropic: { baseUrl: 'https://api.anthropic.com', model: 'claude-haiku-4-5' },
      deepl: { baseUrl: 'https://api-free.deepl.com/v2/translate', model: '' },
      libretranslate: { baseUrl: 'http://127.0.0.1:5000/translate', model: '' },
    },
    apiKeysBySlot: {},
    proxyMode: 'auto',
    proxyUrl: '',
    cdpPortOverride: 0,
  };
}

function sanitizeChannel(raw, { allowInherit = false } = {}) {
  const allowed = allowInherit ? OVERRIDE_ENGINE_MODES : ENGINE_MODES;
  const provider = allowed.includes(raw?.provider) ? raw.provider : (allowInherit ? 'inherit' : 'bing');
  const baseUrl = String(raw?.baseUrl || '').trim().slice(0, 512);
  const model = String(raw?.model || '').trim().slice(0, 160);
  return { provider, baseUrl, model };
}

export function loadConfig(configPath, env = process.env) {
  const defaults = createDefaultConfig(env);
  const disk = readJsonSafe(configPath, null);
  if (!disk || typeof disk !== 'object') return defaults;

  const toggles = {
    title: typeof disk.toggles?.title === 'boolean' ? disk.toggles.title : defaults.toggles.title,
    stepPlan: typeof disk.toggles?.stepPlan === 'boolean' ? disk.toggles.stepPlan : defaults.toggles.stepPlan,
    focus: typeof disk.toggles?.focus === 'boolean' ? disk.toggles.focus : defaults.toggles.focus,
    thought: typeof disk.toggles?.thought === 'boolean' ? disk.toggles.thought : defaults.toggles.thought,
    thoughtPretranslate: typeof disk.toggles?.thoughtPretranslate === 'boolean'
      ? disk.toggles.thoughtPretranslate
      : defaults.toggles.thoughtPretranslate,
    swarm: typeof disk.toggles?.swarm === 'boolean' ? disk.toggles.swarm : defaults.toggles.swarm,
  };

  const channels = defaultOverrideChannels();
  for (const key of MODULE_CHANNEL_KEYS) {
    const rawCh = disk.channels?.[key] || (key === 'thought' ? disk.thought : null);
    if (rawCh && typeof rawCh === 'object') {
      channels[key] = sanitizeChannel(rawCh, { allowInherit: true });
    }
  }

  const providerProfiles = { ...defaults.providerProfiles };
  if (disk.providerProfiles && typeof disk.providerProfiles === 'object') {
    for (const [k, v] of Object.entries(disk.providerProfiles)) {
      if (!ENGINE_MODES.includes(k) || !v || typeof v !== 'object') continue;
      providerProfiles[k] = {
        baseUrl: String(v.baseUrl || '').trim().slice(0, 512),
        model: String(v.model || '').trim().slice(0, 160),
      };
    }
  }

  const apiKeysBySlot = {};
  if (disk.apiKeysBySlot && typeof disk.apiKeysBySlot === 'object') {
    for (const [slot, secret] of Object.entries(disk.apiKeysBySlot)) {
      const s = String(slot || '').trim();
      const val = String(secret || '').trim();
      if (s && val) apiKeysBySlot[s] = val;
    }
  }

  const proxyMode = ['auto', 'direct', 'custom'].includes(disk.proxyMode) ? disk.proxyMode : 'auto';
  const cdpPort = Number.parseInt(String(disk.cdpPortOverride || 0), 10);

  return {
    schemaVersion: 2,
    targetLang: normalizeTargetLang(disk.targetLang || defaults.targetLang),
    toggles,
    titleEnabledAt: String(disk.titleEnabledAt || ''),
    primary: sanitizeChannel(disk.primary, { allowInherit: false }),
    channels,
    providerProfiles,
    apiKeysBySlot,
    proxyMode,
    proxyUrl: String(disk.proxyUrl || '').trim().slice(0, 512),
    cdpPortOverride: Number.isInteger(cdpPort) && cdpPort > 0 && cdpPort <= 65535 ? cdpPort : 0,
  };
}

/**
 * 解析指定通道（primary 或 5 大模块之一）的最终运行参数。
 */
export function resolveChannelRuntime(config, channelName = 'primary') {
  const isModule = MODULE_CHANNEL_KEYS.includes(channelName);
  const overrideCh = isModule ? config.channels?.[channelName] : null;
  const usesOverride = Boolean(overrideCh && overrideCh.provider && overrideCh.provider !== 'inherit');
  const raw = usesOverride ? overrideCh : config.primary;

  const spec = getProviderSpec(raw.provider);
  const profile = config.providerProfiles?.[spec.id] || {};
  const baseUrl = raw.baseUrl || profile.baseUrl || spec.defaultBaseUrl;
  const model = raw.model || profile.model || spec.defaultModel;
  const slot = normalizeOriginSlot(spec.id, baseUrl);
  const apiKey = slot ? String(config.apiKeysBySlot?.[slot] || '') : '';

  return {
    channel: usesOverride ? channelName : 'primary',
    requestedChannel: isModule ? channelName : 'primary',
    inheritsPrimary: isModule ? !usesOverride : false,
    provider: spec.id,
    group: spec.group,
    providerName: spec.name,
    baseUrl,
    model,
    slot,
    apiKey,
    hasApiKey: Boolean(apiKey),
    proxyMode: config.proxyMode || 'auto',
    proxyUrl: config.proxyUrl || '',
  };
}

export function checkChannelReadiness(runtime) {
  const spec = getProviderSpec(runtime.provider);
  if (!spec.requiresApiKey) return { ready: true, reason: '' };
  if (runtime.provider === 'openai') {
    try {
      const host = new URL(runtime.baseUrl).hostname.toLowerCase();
      if (host === 'localhost' || host === '127.0.0.1' || host === '::1') {
        if (!runtime.model) return { ready: false, reason: '请填写本地模型 ID' };
        return { ready: true, reason: '' };
      }
    } catch {
      return { ready: false, reason: 'Base URL 格式无效' };
    }
  }
  if (!runtime.apiKey) return { ready: false, reason: `请先为 ${spec.name} 填写 API Key` };
  if (spec.supportsModel && !runtime.model) return { ready: false, reason: '请填写模型 ID' };
  return { ready: true, reason: '' };
}

function applySingleChannelPatch(next, targetObj, chPatch, allowInherit) {
  if (!chPatch || typeof chPatch !== 'object') return targetObj;
  const prev = targetObj;
  const allowed = allowInherit ? OVERRIDE_ENGINE_MODES : ENGINE_MODES;
  const provider = allowed.includes(chPatch.provider) ? chPatch.provider : prev.provider;

  let baseUrl = chPatch.baseUrl !== undefined ? String(chPatch.baseUrl).trim().slice(0, 512) : prev.baseUrl;
  let model = chPatch.model !== undefined ? String(chPatch.model).trim().slice(0, 160) : prev.model;

  if (provider !== prev.provider && provider !== 'inherit') {
    const saved = next.providerProfiles?.[provider];
    if (chPatch.baseUrl === undefined) baseUrl = saved?.baseUrl || '';
    if (chPatch.model === undefined) model = saved?.model || '';
  }

  const updated = { provider, baseUrl, model };
  if (provider !== 'inherit') {
    const spec = getProviderSpec(provider);
    const effectiveBase = baseUrl || spec.defaultBaseUrl;
    next.providerProfiles[provider] = {
      baseUrl: effectiveBase,
      model: model || spec.defaultModel,
    };
    if (chPatch.apiKey !== undefined) {
      const slot = normalizeOriginSlot(provider, effectiveBase);
      if (slot) {
        const cleanKey = String(chPatch.apiKey || '').trim();
        if (cleanKey) next.apiKeysBySlot[slot] = cleanKey;
        else delete next.apiKeysBySlot[slot];
      }
    }
  }
  return updated;
}

export function mergeConfigPatch(current, patch = {}) {
  const next = structuredClone(current);
  if (!next.channels) next.channels = defaultOverrideChannels();

  if (patch.targetLang !== undefined) {
    next.targetLang = normalizeTargetLang(patch.targetLang);
  }

  if (patch.toggles && typeof patch.toggles === 'object') {
    const wasTitleOn = Boolean(next.toggles.title);
    for (const key of ['title', 'stepPlan', 'focus', 'thought', 'thoughtPretranslate', 'swarm']) {
      if (typeof patch.toggles[key] === 'boolean') {
        next.toggles[key] = patch.toggles[key];
      }
    }
    if (!wasTitleOn && next.toggles.title) {
      next.titleEnabledAt = new Date().toISOString();
    } else if (!next.toggles.title) {
      next.titleEnabledAt = '';
    }
  }

  if (patch.primary && typeof patch.primary === 'object') {
    next.primary = applySingleChannelPatch(next, next.primary, patch.primary, false);
  }

  if (patch.channels && typeof patch.channels === 'object') {
    for (const key of MODULE_CHANNEL_KEYS) {
      if (patch.channels[key] && typeof patch.channels[key] === 'object') {
        next.channels[key] = applySingleChannelPatch(next, next.channels[key], patch.channels[key], true);
      }
    }
  }

  if (patch.proxyMode !== undefined && ['auto', 'direct', 'custom'].includes(patch.proxyMode)) {
    next.proxyMode = patch.proxyMode;
  }
  if (patch.proxyUrl !== undefined) {
    next.proxyUrl = String(patch.proxyUrl || '').trim().slice(0, 512);
  }
  if (patch.cdpPortOverride !== undefined) {
    const port = Number.parseInt(String(patch.cdpPortOverride || 0), 10);
    next.cdpPortOverride = Number.isInteger(port) && port > 0 && port <= 65535 ? port : 0;
  }

  return next;
}

export function saveConfigPatch(configPath, patch, env = process.env) {
  const current = loadConfig(configPath, env);
  const next = mergeConfigPatch(current, patch);
  writeJsonAtomic(configPath, next);
  return next;
}

function buildPublicChannelView(config, channelName) {
  const rt = resolveChannelRuntime(config, channelName);
  const ready = checkChannelReadiness(rt);
  const rawProvider = channelName === 'primary'
    ? config.primary.provider
    : (config.channels?.[channelName]?.provider || 'inherit');
  return {
    provider: rawProvider,
    inheritsPrimary: rt.inheritsPrimary,
    effectiveProvider: rt.provider,
    group: rt.group,
    baseUrl: rt.baseUrl,
    model: rt.model,
    slot: rt.slot,
    hasApiKey: rt.hasApiKey,
    maskedApiKey: maskApiKey(rt.apiKey),
    ready: ready.ready,
    readyReason: ready.reason,
  };
}

export function toPublicConfig(config, env = process.env) {
  const savedKeySlots = {};
  for (const [slot, key] of Object.entries(config.apiKeysBySlot || {})) {
    savedKeySlots[slot] = maskApiKey(key);
  }

  const channels = {};
  for (const key of MODULE_CHANNEL_KEYS) {
    channels[key] = buildPublicChannelView(config, key);
  }

  return {
    targetLang: config.targetLang,
    targetLangMeta: getTargetLangMeta(config.targetLang),
    toggles: { ...config.toggles },
    titleEnabledAt: config.titleEnabledAt,
    primary: buildPublicChannelView(config, 'primary'),
    channels,
    providerProfiles: { ...config.providerProfiles },
    savedKeySlots,
    proxyMode: config.proxyMode,
    proxyUrl: config.proxyUrl,
    cdpPortOverride: config.cdpPortOverride,
    siblings: detectSiblingPlugins(env),
    providers: PROVIDER_SPECS,
    targetLanguages: TARGET_LANGUAGES,
  };
}

export function toInjectedClientConfig(config) {
  const readiness = {};
  for (const key of MODULE_CHANNEL_KEYS) {
    readiness[key] = checkChannelReadiness(resolveChannelRuntime(config, key)).ready;
  }
  return {
    targetLang: config.targetLang,
    toggles: { ...config.toggles },
    readiness,
  };
}
