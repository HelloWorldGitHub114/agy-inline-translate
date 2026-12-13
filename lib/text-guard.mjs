/**
 * 文本语种过滤、代码/命令保护与专有符号占位符工具。
 *
 * 设计缘由：
 * - 在调用任何外部翻译接口前，必须把行内代码、URL、文件路径、@提及、#序号等技术标识
 *   替换为稳定占位符，翻译完成后再精确还原，杜绝机翻把文件名或变量名翻坏。
 * - 同时识别并跳过纯命令行、纯路径、已经属于目标语言的文本，避免无谓的接口请求。
 */

const CJK_RE = /[\u3400-\u9FFF\uF900-\uFAFF]/g;
const JA_KANA_RE = /[\u3040-\u30FF]/g;
const KO_HANGUL_RE = /[\uAC00-\uD7AF]/g;
const CYRILLIC_RE = /[\u0400-\u04FF]/g;
const LATIN_WORD_RE = /[A-Za-z]{2,}/g;

const SHELL_CMD_PREFIX_RE = /^(?:sudo\s+)?(?:git|npm|npx|pnpm|yarn|node|python|python3|pip|go|cargo|rustc|docker|kubectl|curl|wget|ssh|scp|powershell|pwsh|cmd|bash|sh|rg|grep|find|ls|dir|cd|mkdir|rm|cp|mv|cat|head|tail|sed|awk|chmod|chown|tar|zip|unzip|make|cmake|mvn|gradle|dotnet|agy)\b/i;

// 实时跳动时长表达式（如 8s / 31s / 1m 10s / 1h 2m / 250ms）
const VOLATILE_DURATION_SRC = '(?:\\d+h\\s*)?(?:\\d+m\\s*)?\\d+(?:\\.\\d+)?(?:ms|s)|\\d+h(?:\\s*\\d+m)?|\\d+m';
const VOLATILE_TIME_SUFFIX_RE = new RegExp(
  `(?:\\s*[·•]\\s*(?:${VOLATILE_DURATION_SRC})|\\s*[(（]\\s*(?:${VOLATILE_DURATION_SRC})\\s*[)）]\\s*(?:…|\\.{3})?)$`,
  'i',
);
const STATIC_UI_LABEL_RE = /^(?:Ran|Running|Analyzed|Edited|Read|Wrote|Created|Deleted|Searched|Listed|Thinking|Working|Compacting|Waiting|Loading|Generating|Retrying|Cancelling|Canceling|Stopping|Initializing|Connecting|Reconnecting|Thought for\b.*|Thinking for\b.*|Worked for\b.*|Compacting\s+(?:context|conversation|history|chat|memory)\b.*|Hook\s+Json\b.*|\d+\s*\/\s*\d+\s+steps?|Waiting for\s+(?:\d+\s*[hms]\s*)+timer\b.*)$/i;

/**
 * 拆离文本末尾的实时跳动计时后缀（如 " · 31s"、" · 1m 10s"、" (8s)"、" (10s)…"），
 * 使核心正文稳定命中缓存，避免每秒数字跳变触发重复远端翻译。
 */
export function splitVolatileTimeSuffix(raw) {
  const s = String(raw || '').trim();
  if (!s) return { core: '', suffix: '' };
  const match = s.match(VOLATILE_TIME_SUFFIX_RE);
  if (!match || match.index === undefined || match.index <= 0) {
    return { core: s, suffix: '' };
  }
  const core = s.slice(0, match.index).trimEnd();
  if (!core) return { core: s, suffix: '' };
  return { core, suffix: s.slice(core.length) };
}

/**
 * 识别宿主写死的固定 UI 状态模板词条（含可选尾部计时器或省略号），交由静态汉化处理。
 */
export function isStaticUiLabel(raw) {
  const { core } = splitVolatileTimeSuffix(raw);
  const base = core.replace(/(?:…|\.{3})+$/, '').trim();
  if (!base) return false;
  return STATIC_UI_LABEL_RE.test(base);
}

/**
 * 判断文本是否看起来像一条纯命令、纯路径、纯代码或纯符号（永不翻译）。
 */
export function looksLikeCodeOrCommand(raw) {
  const s = String(raw || '').trim();
  if (!s || s.length < 2) return true;
  // 纯数字、时间、百分比、版本号
  if (/^[\d\s.,:%/+\-*_=<>()[\]{}|~^$#@!?&;'"\\-]+$/.test(s)) return true;
  if (/^v?\d+\.\d+(?:\.\d+)?(?:-[\w.-]+)?$/i.test(s)) return true;
  if (/^\d+(?:\.\d+)?\s*(?:ms|s|m|h|kb|mb|gb|tok\/s|tokens?)$/i.test(s)) return true;
  // 纯 URL / Windows 或 POSIX 文件路径
  if (/^(?:https?|wss?|file|plugin|sidecar|customization):\/\/\S+$/i.test(s)) return true;
  if (/^[A-Za-z]:\\[^\s]+$/.test(s)) return true;
  if (/^(?:\.{0,2}\/|~\/)[\w./-]+$/.test(s)) return true;
  // 带中点前缀的孤立服务/标识名（如 "· magpie-memory"）
  if (/^[·•]\s*[A-Za-z0-9_][A-Za-z0-9_./:-]*$/.test(s)) return true;
  // 单个 snake_case / camelCase / 带扩展名文件名（兼容数字开头如 390x844-full.png）
  if (/^[A-Za-z0-9_][A-Za-z0-9_./:-]*$/.test(s) && !s.includes(' ') && /[A-Za-z]/.test(s)) {
    if (s.includes('_') || s.includes('/') || s.includes('.') || s.includes('::') || /[a-z][A-Z]/.test(s)) {
      return true;
    }
  }
  // 明显命令行（带 flag 或管道）
  if (SHELL_CMD_PREFIX_RE.test(s) && (/\s--?[A-Za-z]/.test(s) || /[|;&><]/.test(s) || s.includes('/') || s.includes('\\'))) {
    return true;
  }
  // JSON / 代码块开头
  if ((s.startsWith('{') && s.endsWith('}')) || (s.startsWith('[') && s.endsWith(']'))) return true;
  return false;
}

/**
 * 去掉行内代码、URL、路径等非自然语言片段后，检查是否还有需要翻译的外语正文。
 */
export function stripNonProse(raw) {
  return String(raw || '')
    .replace(/`[^`]+`/g, ' ')
    .replace(/(?:https?|wss?|file|plugin|sidecar):\/\/\S+/gi, ' ')
    .replace(/[A-Za-z]:\\[^\s`'")]+/g, ' ')
    .replace(/(?:^|\s)\/[\w.-]+(?:\/[\w.-]+)+/g, ' ')
    .replace(/(?:^|\s)--?[A-Za-z0-9][\w-]*/g, ' ')
    .replace(/@[A-Za-z0-9_.-]+/g, ' ')
    .replace(/#\d+\b/g, ' ')
    .trim();
}

/**
 * 判断一段文本对于目标语言是否值得发起翻译。
 */
export function needsTranslation(raw, targetLang = 'zh-Hans') {
  const s = String(raw || '').trim();
  if (!s || looksLikeCodeOrCommand(s)) return false;

  const prose = stripNonProse(s);
  if (!prose || prose.length < 2) return false;

  const latinWords = prose.match(LATIN_WORD_RE) || [];
  const latinChars = latinWords.reduce((sum, w) => sum + w.length, 0);
  const cjkCount = (prose.match(CJK_RE) || []).length;
  const kanaCount = (prose.match(JA_KANA_RE) || []).length;
  const hangulCount = (prose.match(KO_HANGUL_RE) || []).length;
  const cyrillicCount = (prose.match(CYRILLIC_RE) || []).length;

  const lang = String(targetLang || 'zh-Hans').toLowerCase();
  if (lang.startsWith('zh')) {
    if (latinChars < 3) return false;
    // 已经是中文为主且只夹杂少量英文专词（如“检查 API 配置”），不要去翻译
    if (cjkCount > 0 && cjkCount * 2.4 >= latinChars) return false;
    return latinWords.length >= 1;
  }
  if (lang.startsWith('ja')) {
    if (kanaCount >= 2 && kanaCount + cjkCount >= latinChars) return false;
    return latinChars >= 3;
  }
  if (lang.startsWith('ko')) {
    if (hangulCount >= 2 && hangulCount * 2 >= latinChars) return false;
    return latinChars >= 3;
  }
  if (lang.startsWith('ru')) {
    if (cyrillicCount >= 3 && cyrillicCount >= latinChars) return false;
    return latinChars >= 3;
  }
  // 其他拉丁语系目标语言（es/fr/de/pt-BR）：只要有英文句子结构就允许翻译
  return latinWords.length >= 2;
}

/**
 * 保护技术符号（行内反引号、URL、文件路径、@mention、#seq、[tag]），返回替换后的文本与还原表。
 */
export function protectTechnicalTokens(text) {
  const tokens = [];
  const put = (match) => {
    const idx = tokens.length;
    tokens.push(match);
    return `⟪T${idx}⟫`;
  };

  let out = String(text || '');
  // 1. 行内反引号代码
  out = out.replace(/`[^`\r\n]{1,180}`/g, put);
  // 2. URL
  out = out.replace(/\b(?:https?|wss?|file|plugin|sidecar|customization):\/\/[^\s<>()]+/gi, put);
  // 3. Windows 绝对路径
  out = out.replace(/\b[A-Za-z]:\\(?:[^\s`'",;()<>|*?]+\\)*[^\s`'",;()<>|*?]+/g, put);
  // 4. POSIX 多段路径
  out = out.replace(/(?<![A-Za-z0-9_])(?:~|\.\.?|)\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+/g, put);
  // 5. 带常见代码/数据扩展名的独立文件名（如 transcript.jsonl / config.mjs）
  out = out.replace(/\b[A-Za-z0-9_-]+\.(?:jsonl|json|mjs|cjs|js|ts|tsx|jsx|py|go|rs|java|cpp|hpp|c|h|cs|md|html|css|scss|yaml|yml|toml|ini|xml|sql|sh|ps1|bat|env|lock|svg|png|jpg|pdf|zip|tar|gz)\b/gi, put);
  // 6. Swarm @mention / #channel / #seq 编号 / CLI flags
  out = out.replace(/(?<![A-Za-z0-9_])@[a-zA-Z0-9_-]{2,32}\b/g, put);
  out = out.replace(/(?<![A-Za-z0-9_])#(?:\d+|[a-z][a-z0-9_-]{1,24})\b/g, put);
  out = out.replace(/(?<=\s)--[a-zA-Z0-9][a-zA-Z0-9_-]*/g, put);

  return { masked: out, tokens };
}

/**
 * 精确还原占位符（兼容部分翻译引擎在占位符两侧插入空格或改变角括号全角形态的情况）。
 */
export function restoreTechnicalTokens(translatedText, tokens) {
  if (!tokens || !tokens.length) return String(translatedText || '');
  let out = String(translatedText || '');
  out = out.replace(/[⟪《<]\s*T\s*(\d+)\s*[⟫》>]/gi, (full, numStr) => {
    const idx = Number.parseInt(numStr, 10);
    return Number.isInteger(idx) && idx >= 0 && idx < tokens.length ? tokens[idx] : full;
  });
  return out;
}
