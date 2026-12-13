/**
 * 生成注入到 Antigravity 桌面端主窗口与蜂群看板的自包含原位翻译脚本。
 *
 * 设计缘由：
 * - 纯浏览器侧零依赖代码，通过 CDP Runtime.addBinding 与 Sidecar 后端安全通信。
 * - 精准边界：
 *   - 主窗口（desktop）：只翻译步骤计划、实时焦点/执行状态、工具步骤标题、以及手动展开的思考过程；
 *     绝不触碰 AI 最终中文/英文回复正文、用户消息、代码块、命令输出与文件路径。
 *   - 蜂群看板（swarm）：只翻译蜂群标题、目标、概览、状态与协作板消息，绝不触碰原始 JSON 视图与代码块。
 * - 支持双击原地切换原文/译文；关闭任意模块开关或插件卸载时，无损还原所有 DOM 节点为原始英文。
 */

import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readJsonSafe } from './paths.mjs';

const INJECTED_SCRIPT_VERSION = readJsonSafe(
  join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json'),
  {},
)?.version || '1.0.0';

export function buildInjectedScript({ mode = 'desktop', initialConfig = {}, bindingName = '__agyInlineTranslateSend' } = {}) {
  const modeJson = JSON.stringify(mode);
  const configJson = JSON.stringify(initialConfig);
  const bindingJson = JSON.stringify(bindingName);
  const versionJson = JSON.stringify(INJECTED_SCRIPT_VERSION);

  return `(() => {
  const MODE = ${modeJson};
  const BINDING_NAME = ${bindingJson};
  const INIT_CONFIG = ${configJson};
  const SCRIPT_VERSION = ${versionJson};

  // 若已注入同一版本则仅刷新配置；若是旧版本则先无损卸载再热替换挂载新版
  if (window.__AGY_INLINE_TRANSLATE_ACTIVE__) {
    if (window.__AGY_INLINE_TRANSLATE_VERSION__ === SCRIPT_VERSION) {
      if (typeof window.__agyInlineTranslateApplyConfig === 'function') {
        window.__agyInlineTranslateApplyConfig(INIT_CONFIG);
      }
      return;
    }
    if (typeof window.__agyInlineTranslateTeardown === 'function') {
      try { window.__agyInlineTranslateTeardown(); } catch {}
    }
  }
  window.__AGY_INLINE_TRANSLATE_ACTIVE__ = true;
  window.__AGY_INLINE_TRANSLATE_VERSION__ = SCRIPT_VERSION;

  const state = {
    mode: MODE,
    config: INIT_CONFIG || { targetLang: 'zh-Hans', toggles: {}, readiness: {} },
    pendingReqs: new Map(),
    nextReqSeq: 1,
    cache: new Map(),
    failedUntil: new Map(),
    textNodeRecords: new Map(), // TextNode -> { origRaw, origCore, trCore, trWithSpace, kind, showingTr, userToggledOriginal }
    inFlightInline: new Map(), // ck -> Set<TextNode>
    boundDblClickEls: new WeakSet(),
    thoughtStates: new WeakMap(),
    thoughtPanels: new Set(),
    inlineQueues: new Map(), // kind -> { moduleName, entries: [] }
    flushTimer: null,
    scanScheduled: false,
    scanTimer: null,
    lastScanAt: 0,
    lastReportedConversationId: '',
    observerActive: false,
    tearingDown: false,
  };

  const MAX_LOCAL_CACHE = 2400;
  const PROTECTED_TAGS = new Set(['PRE', 'CODE', 'KBD', 'SAMP', 'VAR', 'TEXTAREA', 'INPUT', 'SELECT', 'SCRIPT', 'STYLE', 'SVG', 'NOSCRIPT']);
  const SHELL_PREFIX_RE = /^(?:sudo\\s+)?(?:git|npm|npx|pnpm|yarn|node|python|python3|pip|go|cargo|docker|kubectl|curl|wget|powershell|pwsh|cmd|bash|sh|rg|grep|find|ls|dir|cd|mkdir|rm|cp|mv|cat|sed|awk|make|agy)\\b/i;

  function setLocalCache(key, val) {
    if (state.cache.size >= MAX_LOCAL_CACHE) {
      const oldest = state.cache.keys().next().value;
      if (oldest !== undefined) state.cache.delete(oldest);
    }
    state.cache.set(key, val);
  }

  function cacheKey(kind, text) {
    return (state.config.targetLang || 'zh-Hans') + '::' + kind + '::' + text;
  }

  function looksLikeCodeOrCmd(raw) {
    const s = String(raw || '').trim();
    if (!s || s.length < 2) return true;
    if (/^[\\d\\s.,:%/+\\-*_=<>()[\\]{}|~^$#@!?&;'"\\\\-]+$/.test(s)) return true;
    if (/^v?\\d+\\.\\d+(?:\\.\\d+)?(?:-[\\w.-]+)?$/i.test(s)) return true;
    if (/^\\d+(?:\\.\\d+)?\\s*(?:ms|s|m|h|kb|mb|gb|tok\\/s|tokens?)$/i.test(s)) return true;
    if (/^(?:https?|wss?|file|plugin|sidecar):\\/\\/\\S+$/i.test(s)) return true;
    if (/^[A-Za-z]:\\\\[^\\s]+$/.test(s)) return true;
    if (/^(?:\\.{0,2}\\/|~\\/)[\\w./-]+$/.test(s)) return true;
    if (/^@[a-zA-Z0-9_-]+$/.test(s) || /^#[a-zA-Z0-9_-]+$/.test(s)) return true;
    if (/^[·•]\\s*[A-Za-z0-9_][A-Za-z0-9_./:-]*$/.test(s)) return true;
    if (/^[A-Za-z0-9_][A-Za-z0-9_./:-]*$/.test(s) && !s.includes(' ') && /[A-Za-z]/.test(s)) {
      if (s.includes('_') || s.includes('/') || s.includes('.') || s.includes('::') || /[a-z][A-Z]/.test(s)) return true;
    }
    if (SHELL_PREFIX_RE.test(s) && (/\\s--?[A-Za-z]/.test(s) || /[|;&><]/.test(s) || s.includes('/') || s.includes('\\\\'))) return true;
    if ((s.startsWith('{') && s.endsWith('}')) || (s.startsWith('[') && s.endsWith(']'))) return true;
    return false;
  }

  function needsTranslation(raw) {
    const s = String(raw || '').trim();
    if (!s || looksLikeCodeOrCmd(s)) return false;
    const prose = s
      .replace(/\`[^\`]+\`/g, ' ')
      .replace(/(?:https?|wss?|file|plugin|sidecar):\\/\\/\\S+/gi, ' ')
      .replace(/[A-Za-z]:\\\\[^\\s\`'")]+/g, ' ')
      .replace(/@[A-Za-z0-9_.-]+/g, ' ')
      .replace(/#\\d+\\b/g, ' ')
      .trim();
    if (!prose || prose.length < 2) return false;

    const latinMatches = prose.match(/[A-Za-z]{2,}/g) || [];
    const latinChars = latinMatches.reduce((acc, w) => acc + w.length, 0);
    const cjkCount = (prose.match(/[\\u3400-\\u9FFF\\uF900-\\uFAFF]/g) || []).length;
    const lang = String(state.config.targetLang || 'zh-Hans').toLowerCase();

    if (lang.startsWith('zh')) {
      if (latinChars < 3) return false;
      if (cjkCount > 0 && cjkCount * 2.4 >= latinChars) return false;
      return latinMatches.length >= 1;
    }
    return latinMatches.length >= 2;
  }

  function isChannelReady(channelKey) {
    const r = state.config?.readiness;
    if (r && typeof r[channelKey] === 'boolean') return r[channelKey];
    return true;
  }

  function isKindEnabled(kind) {
    const t = state.config?.toggles || {};
    if (state.mode === 'swarm') {
      return Boolean(t.swarm && isChannelReady('swarm'));
    }
    if (kind === 'step_plan') return Boolean(t.stepPlan && isChannelReady('stepPlan'));
    if (kind === 'focus') return Boolean(t.focus && isChannelReady('focus'));
    if (kind === 'thought' || kind === 'tool_title' || kind === 'subagent') {
      return Boolean(t.thought && isChannelReady('thought'));
    }
    return false;
  }

  function isDomTranslationActive() {
    if (state.tearingDown) return false;
    if (state.mode === 'swarm') return isKindEnabled('swarm');
    return isKindEnabled('step_plan') || isKindEnabled('focus') || isKindEnabled('thought');
  }

  function reportActiveConversationIfChanged() {
    if (state.mode !== 'desktop') return;
    const m = String(window.location.href || '').match(/\\/c\\/([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})/i);
    const cid = m ? m[1] : '';
    if (!cid || cid === state.lastReportedConversationId) return;
    state.lastReportedConversationId = cid;
    const sendFn = window[BINDING_NAME];
    if (typeof sendFn === 'function') {
      try {
        sendFn(JSON.stringify({ reqId: 'cid_' + Date.now(), action: 'active_conversation', payload: { conversationId: cid } }));
      } catch {}
    }
  }

  function isProtectedElement(el) {
    let cur = el;
    while (cur && cur.nodeType === 1) {
      if (PROTECTED_TAGS.has(cur.tagName)) return true;
      if (cur.classList && cur.classList.contains('context-scope-mention')) return true;
      if (cur.getAttribute && (
        cur.getAttribute('data-agy-tr-ui') === '1'
        || cur.getAttribute('data-testid') === 'swarm-raw'
        || cur.getAttribute('data-testid') === 'tool-group-elapsed'
        || cur.getAttribute('data-testid') === 'background-task-command'
        || cur.getAttribute('data-testid') === 'user-message'
        || cur.getAttribute('data-testid') === 'agent-message-bubble'
        || cur.getAttribute('data-testid') === 'planner-response-text'
        || cur.getAttribute('data-testid') === 'system-message-row'
        || cur.getAttribute('data-testid') === 'thinking-collapsible-trigger'
        || cur.getAttribute('data-testid') === 'worked-for-collapsible'
        || cur.getAttribute('data-testid') === 'markdown-table-menu'
        || cur.getAttribute('data-testid') === 'artifact-card-split-button'
        || cur.hasAttribute('data-screenshot-volatile')
      )) {
        return true;
      }
      cur = cur.parentElement;
    }
    return false;
  }

  // 拆离末尾实时跳动的计时后缀（如 " · 31s"、" · 1m 10s"、" (8s)"、" (10s)…"），避免每秒重翻整句
  const VOLATILE_DURATION_SRC = '(?:\\\\d+h\\\\s*)?(?:\\\\d+m\\\\s*)?\\\\d+(?:\\\\.\\\\d+)?(?:ms|s)|\\\\d+h(?:\\\\s*\\\\d+m)?|\\\\d+m';
  const VOLATILE_TIME_SUFFIX_RE = new RegExp(
    '(?:\\\\s*[·•]\\\\s*(?:' + VOLATILE_DURATION_SRC + ')|\\\\s*[(（]\\\\s*(?:' + VOLATILE_DURATION_SRC + ')\\\\s*[)）]\\\\s*(?:…|\\\\.{3})?)$',
    'i'
  );
  const STATIC_UI_LABEL_RE = /^(?:Ran|Running|Analyzed|Edited|Read|Wrote|Created|Deleted|Searched|Listed|Thinking|Working|Compacting|Waiting|Loading|Generating|Retrying|Cancelling|Canceling|Stopping|Initializing|Connecting|Reconnecting|Thought for\\b.*|Thinking for\\b.*|Worked for\\b.*|Compacting\\s+(?:context|conversation|history|chat|memory)\\b.*|Hook\\s+Json\\b.*|\\d+\\s*\\/\\s*\\d+\\s+steps?|Waiting for\\s+(?:\\d+\\s*[hms]\\s*)+timer\\b.*)$/i;

  function splitVolatileTimeSuffix(raw) {
    const s = String(raw || '').trim();
    if (!s) return { core: '', suffix: '' };
    const m = s.match(VOLATILE_TIME_SUFFIX_RE);
    if (!m || m.index === undefined || m.index <= 0) return { core: s, suffix: '' };
    const core = s.slice(0, m.index).trimEnd();
    if (!core) return { core: s, suffix: '' };
    return { core, suffix: s.slice(core.length) };
  }

  // 固定 UI 模板词条、静态状态词（含实时计时器）留给静态汉化插件，动态翻译主动跳过
  function isStaticUiLabel(trimmed) {
    const parts = splitVolatileTimeSuffix(trimmed);
    const base = parts.core.replace(/(?:…|\\.{3})+$/, '').trim();
    if (!base) return false;
    return STATIC_UI_LABEL_RE.test(base);
  }

  function collectLeafTextNodes(rootEl) {
    const out = [];
    if (!rootEl || !rootEl.isConnected) return out;
    const walker = document.createTreeWalker(rootEl, NodeFilter.SHOW_TEXT, null);
    let node;
    while ((node = walker.nextNode())) {
      if (!node.parentElement) continue;
      if (isProtectedElement(node.parentElement)) continue;
      const val = (node.nodeValue || '').trim();
      if (val.length >= 2) out.push(node);
    }
    return out;
  }

  function callBackendTranslate(moduleName, kind, items) {
    return new Promise((resolve) => {
      const sendFn = window[BINDING_NAME];
      if (typeof sendFn !== 'function' || !items.length) {
        resolve({});
        return;
      }
      const reqId = 'r' + (state.nextReqSeq++) + '_' + Date.now();
      const timer = setTimeout(() => {
        state.pendingReqs.delete(reqId);
        resolve({});
      }, 30000);
      state.pendingReqs.set(reqId, {
        resolve: (res) => {
          clearTimeout(timer);
          resolve(res?.translations || {});
        },
      });
      try {
        sendFn(JSON.stringify({
          reqId,
          action: 'translate',
          payload: { module: moduleName, kind, items },
        }));
      } catch {
        clearTimeout(timer);
        state.pendingReqs.delete(reqId);
        resolve({});
      }
    });
  }

  window.__agyInlineTranslateRecv = (reqId, result) => {
    const entry = state.pendingReqs.get(reqId);
    if (!entry) return;
    state.pendingReqs.delete(reqId);
    entry.resolve(result || {});
  };

  function peekTooltipText() {
    return String(state.config?.targetLang || 'zh-Hans').toLowerCase().startsWith('zh')
      ? '双击切换原文 / 译文'
      : 'Double-click to toggle original / translated';
  }

  function bindDoubleClickToggle(parentEl, textNode) {
    if (!parentEl || state.boundDblClickEls.has(parentEl)) return;
    state.boundDblClickEls.add(parentEl);
    if (!parentEl.title) parentEl.title = peekTooltipText();
    parentEl.addEventListener('dblclick', (ev) => {
      const rec = state.textNodeRecords.get(textNode);
      if (!rec) return;
      ev.stopPropagation();
      rec.userToggledOriginal = !rec.userToggledOriginal;
      rec.showingTr = !rec.userToggledOriginal;
      textNode.nodeValue = rec.showingTr ? rec.trWithSpace : rec.origRaw;
    });
  }

  function applyInlineTranslation(textNode, expectedCore, trCore, kind) {
    if (!textNode || !textNode.isConnected) return;
    const curVal = textNode.nodeValue || '';
    const existing = state.textNodeRecords.get(textNode);
    if (existing && existing.userToggledOriginal && existing.origCore === expectedCore) {
      if (curVal !== existing.trWithSpace) existing.origRaw = curVal;
      return;
    }
    if (existing && curVal === existing.trWithSpace && existing.origCore === expectedCore && existing.trCore === trCore) {
      return;
    }

    // 保留前后空白与最新实时计时后缀，避免等待译文期间秒数更新后回写旧秒数
    const leading = (curVal.match(/^\\s*/) || [''])[0];
    const trailing = (curVal.match(/\\s*$/) || [''])[0];
    const curTrimmed = curVal.trim();
    const curParts = splitVolatileTimeSuffix(curTrimmed);
    if (curParts.core !== expectedCore) {
      // 文本已被宿主切换为新核心文案，放弃写入旧译文
      return;
    }

    const trWithSpace = leading + trCore + curParts.suffix + trailing;
    const rec = existing || {
      origRaw: curVal,
      origCore: expectedCore,
      trCore,
      trWithSpace,
      kind,
      showingTr: true,
      userToggledOriginal: false,
    };
    rec.origRaw = curVal;
    rec.origCore = expectedCore;
    rec.trCore = trCore;
    rec.trWithSpace = trWithSpace;
    rec.kind = kind;
    rec.showingTr = true;
    state.textNodeRecords.set(textNode, rec);

    if (textNode.nodeValue !== trWithSpace) {
      textNode.nodeValue = trWithSpace;
    }
    if (textNode.parentElement) {
      bindDoubleClickToggle(textNode.parentElement, textNode);
    }
  }

  function queueInlineTextNode(textNode, moduleName, kind) {
    if (!textNode || !textNode.isConnected || !isKindEnabled(kind)) return;
    const existing = state.textNodeRecords.get(textNode);
    const curRaw = textNode.nodeValue || '';

    if (existing && curRaw === existing.trWithSpace) return;

    const trimmed = curRaw.trim();
    if (!trimmed) return;
    const parts = splitVolatileTimeSuffix(trimmed);
    const core = parts.core;

    if (existing) {
      if (existing.origCore === core) {
        if (existing.userToggledOriginal) {
          const leading = (curRaw.match(/^\\s*/) || [''])[0];
          const trailing = (curRaw.match(/\\s*$/) || [''])[0];
          existing.origRaw = curRaw;
          existing.trWithSpace = leading + existing.trCore + parts.suffix + trailing;
          return;
        }
        const ckExisting = cacheKey(kind, core);
        const cachedExisting = state.cache.get(ckExisting) || existing.trCore;
        if (cachedExisting) {
          applyInlineTranslation(textNode, core, cachedExisting, kind);
          return;
        }
      } else {
        // 宿主更新了核心文本内容，重置旧记录
        state.textNodeRecords.delete(textNode);
      }
    }

    if (!core || !needsTranslation(core) || isStaticUiLabel(trimmed)) return;

    const ck = cacheKey(kind, core);
    const cached = state.cache.get(ck);
    if (cached) {
      applyInlineTranslation(textNode, core, cached, kind);
      return;
    }

    if ((state.failedUntil.get(ck) || 0) > Date.now()) return;

    // 同一核心文本正在翻译中时直接复用在途请求（兼容等待期内计时秒数跳动）
    const inFlightNodes = state.inFlightInline.get(ck);
    if (inFlightNodes) {
      inFlightNodes.add(textNode);
      return;
    }

    let bucket = state.inlineQueues.get(kind);
    if (!bucket) {
      bucket = { moduleName, entries: [] };
      state.inlineQueues.set(kind, bucket);
    }
    const prevIdx = bucket.entries.findIndex((e) => e.node === textNode);
    if (prevIdx >= 0) {
      bucket.entries[prevIdx] = { node: textNode, core, ck };
    } else {
      bucket.entries.push({ node: textNode, core, ck });
    }
    scheduleFlush();
  }

  function scheduleFlush() {
    if (state.flushTimer) return;
    state.flushTimer = setTimeout(() => {
      state.flushTimer = null;
      flushInlineQueues();
    }, 90);
  }

  async function flushInlineQueues() {
    if (!state.inlineQueues.size) return;
    const batchMap = new Map(state.inlineQueues);
    state.inlineQueues.clear();

    for (const [kind, bucket] of batchMap.entries()) {
      if (!isKindEnabled(kind)) continue;
      const entries = bucket.entries.filter((e) => e.node && e.node.isConnected);
      if (!entries.length) continue;

      // 按核心原文去重发送，并登记在途集合拦截秒数跳变引发的并发重发
      const uniqueCoreToGroup = new Map();
      const items = [];
      for (const e of entries) {
        let group = uniqueCoreToGroup.get(e.core);
        if (!group) {
          if (state.inFlightInline.has(e.ck)) {
            state.inFlightInline.get(e.ck).add(e.node);
            continue;
          }
          const id = 'i' + items.length;
          const nodeSet = new Set();
          state.inFlightInline.set(e.ck, nodeSet);
          group = { id, core: e.core, ck: e.ck, nodeSet };
          uniqueCoreToGroup.set(e.core, group);
          items.push({ id, text: e.core });
        }
        group.nodeSet.add(e.node);
      }
      if (!items.length) continue;

      try {
        const translations = await callBackendTranslate(bucket.moduleName, kind, items);
        for (const [, group] of uniqueCoreToGroup.entries()) {
          const tr = translations[group.id];
          if (typeof tr === 'string' && tr.trim()) {
            const trCore = tr.trim();
            setLocalCache(group.ck, trCore);
            if (isKindEnabled(kind)) {
              for (const node of group.nodeSet) {
                applyInlineTranslation(node, group.core, trCore, kind);
              }
            }
          } else {
            state.failedUntil.set(group.ck, Date.now() + 30000);
          }
        }
      } finally {
        for (const [, group] of uniqueCoreToGroup.entries()) {
          state.inFlightInline.delete(group.ck);
        }
      }
    }
  }

  // ---- 思考过程按需段落翻译（支持流式封口 + 双击切换原文/译文）----

  function findThinkingPanel(triggerBtn) {
    if (!triggerBtn || triggerBtn.getAttribute('aria-expanded') !== 'true') return null;
    let wrapper = triggerBtn.parentElement;
    for (let depth = 0; depth < 3 && wrapper; depth += 1) {
      const panel = wrapper.querySelector('.cursor-edit, .border-l.border-border');
      if (panel && !triggerBtn.contains(panel)) return panel;
      wrapper = wrapper.parentElement;
    }
    return null;
  }

  function extractThoughtParagraphs(sourceRoot) {
    if (!sourceRoot) return [];
    const blocks = sourceRoot.querySelectorAll('p, li, h1, h2, h3, h4, blockquote');
    const out = [];
    if (blocks.length > 0) {
      blocks.forEach((el) => {
        if (el.closest('pre')) return;
        if (el.tagName === 'LI' && el.querySelector('p')) return;
        const txt = (el.textContent || '').trim();
        if (txt) out.push(txt);
      });
    }
    if (out.length === 0) {
      const raw = (sourceRoot.textContent || '').trim();
      if (raw) {
        raw.split(/\\n{2,}/).forEach((seg) => {
          const t = seg.trim();
          if (t) out.push(t);
        });
      }
    }
    return out;
  }

  function syncThoughtTypography(sourceRoot, trBody) {
    if (!sourceRoot || !trBody) return;
    // 若 sourceRoot 当前可见，采集其内部段落的真实计算排版样式（缓存到 dataset 避免隐藏后失真）
    if (sourceRoot.style.display !== 'none') {
      const sample = sourceRoot.querySelector('p, li') || sourceRoot;
      const cs = window.getComputedStyle(sample);
      if (cs.fontSize) trBody.dataset.origFontSize = cs.fontSize;
      if (cs.lineHeight) trBody.dataset.origLineHeight = cs.lineHeight;
      if (cs.fontFamily) trBody.dataset.origFontFamily = cs.fontFamily;
      if (cs.fontWeight) trBody.dataset.origFontWeight = cs.fontWeight;
      if (cs.color) trBody.dataset.origColor = cs.color;
      if (cs.marginBottom && cs.marginBottom !== '0px') trBody.dataset.origGap = cs.marginBottom;
    }
    if (sourceRoot.className && trBody.className !== sourceRoot.className) {
      trBody.className = sourceRoot.className;
    }
    trBody.style.fontSize = trBody.dataset.origFontSize || 'inherit';
    trBody.style.lineHeight = trBody.dataset.origLineHeight || 'inherit';
    trBody.style.fontFamily = trBody.dataset.origFontFamily || 'inherit';
    trBody.style.fontWeight = trBody.dataset.origFontWeight || 'inherit';
    trBody.style.color = trBody.dataset.origColor || 'inherit';
  }

  function renderThoughtView(panelEl, sourceRoot, st, trBody) {
    if (!panelEl || !sourceRoot || !trBody) return;
    const paragraphs = extractThoughtParagraphs(sourceRoot);
    const hasAnyCached = paragraphs.some((p) => needsTranslation(p) && state.cache.has(cacheKey('thought', p)));

    if (isKindEnabled('thought') && st.showingTr && hasAnyCached && !st.userToggledOriginal) {
      syncThoughtTypography(sourceRoot, trBody);
      const pGap = trBody.dataset.origGap || '0.6em';
      trBody.textContent = '';
      paragraphs.forEach((p, idx) => {
        const tr = state.cache.get(cacheKey('thought', p)) || p;
        const pEl = document.createElement('p');
        pEl.style.cssText = idx === paragraphs.length - 1 ? 'margin:0;' : ('margin:0 0 ' + pGap + ' 0;');
        pEl.textContent = tr;
        trBody.appendChild(pEl);
      });
      sourceRoot.style.display = 'none';
      trBody.style.display = 'block';
    } else {
      sourceRoot.style.display = '';
      trBody.style.display = 'none';
    }
  }

  async function translateThoughtBatch(panelEl, sourceRoot, st, trBody, entries) {
    const items = [];
    const ckById = new Map();
    entries.forEach((e, idx) => {
      if (state.cache.has(e.ck) || st.inFlightSet.has(e.ck)) return;
      st.inFlightSet.add(e.ck);
      const id = 'p' + idx;
      items.push({ id, text: e.text });
      ckById.set(id, e.ck);
    });
    if (!items.length) return;

    try {
      const translations = await callBackendTranslate('desktop.thought', 'thought', items);
      for (const it of items) {
        const ck = ckById.get(it.id);
        const tr = translations[it.id];
        if (typeof tr === 'string' && tr.trim()) {
          setLocalCache(ck, tr.trim());
        } else {
          state.failedUntil.set(ck, Date.now() + 30000);
        }
      }
      if (!st.userToggledOriginal && isKindEnabled('thought')) {
        st.showingTr = true;
      }
    } finally {
      for (const it of items) st.inFlightSet.delete(ckById.get(it.id));
      if (panelEl.isConnected) renderThoughtView(panelEl, sourceRoot, st, trBody);
    }
  }

  function ensureThoughtPanel(panelEl, autoAllowed, isStreaming) {
    if (!panelEl || !panelEl.isConnected || !isKindEnabled('thought')) return;
    const sourceRoot = panelEl.firstElementChild;
    if (!sourceRoot || sourceRoot.getAttribute('data-agy-tr-ui') === '1') return;

    const paragraphs = extractThoughtParagraphs(sourceRoot);
    if (!paragraphs.length || !paragraphs.some((p) => needsTranslation(p))) return;

    let st = state.thoughtStates.get(panelEl);
    if (!st) {
      st = {
        showingTr: false,
        inFlightSet: new Set(),
        sealedTimer: null,
        tailTimer: null,
        userToggledOriginal: false,
      };
      state.thoughtStates.set(panelEl, st);
    }
    state.thoughtPanels.add(panelEl);

    let trBody = panelEl.querySelector(':scope > [data-agy-tr-thought="1"]');
    if (!trBody) {
      trBody = document.createElement('div');
      trBody.setAttribute('data-agy-tr-thought', '1');
      trBody.setAttribute('data-agy-tr-ui', '1');
      trBody.title = peekTooltipText();
      trBody.style.cssText = 'display:none;white-space:pre-wrap;word-break:break-word;cursor:text;';
      syncThoughtTypography(sourceRoot, trBody);
      if (!sourceRoot.title) sourceRoot.title = peekTooltipText();

      const togglePeek = (ev) => {
        const curParas = extractThoughtParagraphs(sourceRoot);
        if (!st.showingTr && !curParas.some((p) => state.cache.has(cacheKey('thought', p)))) return;
        ev.stopPropagation();
        st.userToggledOriginal = !st.userToggledOriginal;
        st.showingTr = !st.userToggledOriginal;
        renderThoughtView(panelEl, sourceRoot, st, trBody);
      };
      trBody.addEventListener('dblclick', togglePeek);
      sourceRoot.addEventListener('dblclick', togglePeek);
      panelEl.appendChild(trBody);
    }

    const hasCached = paragraphs.some((p) => needsTranslation(p) && state.cache.has(cacheKey('thought', p)));
    if (hasCached && autoAllowed && !st.userToggledOriginal) {
      st.showingTr = true;
      renderThoughtView(panelEl, sourceRoot, st, trBody);
    }

    if (!autoAllowed || st.userToggledOriginal) {
      renderThoughtView(panelEl, sourceRoot, st, trBody);
      return;
    }

    // 已封口段落立即译，流式末尾段落稳态节流 950ms
    const sealedEnd = isStreaming ? Math.max(0, paragraphs.length - 1) : paragraphs.length;
    const uncachedSealed = [];
    for (let i = 0; i < sealedEnd; i += 1) {
      const p = paragraphs[i];
      if (!needsTranslation(p)) continue;
      const ck = cacheKey('thought', p);
      if (!state.cache.has(ck) && !st.inFlightSet.has(ck) && Date.now() >= (state.failedUntil.get(ck) || 0)) {
        uncachedSealed.push({ text: p, ck });
      }
    }

    if (uncachedSealed.length > 0 && !st.sealedTimer) {
      st.sealedTimer = setTimeout(() => {
        st.sealedTimer = null;
        if (panelEl.isConnected && document.visibilityState === 'visible' && !st.userToggledOriginal) {
          translateThoughtBatch(panelEl, sourceRoot, st, trBody, uncachedSealed);
        }
      }, 80);
    }

    if (isStreaming && paragraphs.length > 0) {
      const tailText = paragraphs[paragraphs.length - 1];
      const tailCk = cacheKey('thought', tailText);
      if (tailText.length >= 24 && needsTranslation(tailText) && !state.cache.has(tailCk) && !st.inFlightSet.has(tailCk)) {
        if (!st.tailTimer) {
          st.tailTimer = setTimeout(() => {
            st.tailTimer = null;
            if (!panelEl.isConnected || document.visibilityState !== 'visible' || st.userToggledOriginal) return;
            const latest = extractThoughtParagraphs(sourceRoot);
            const txt = latest[latest.length - 1];
            if (!txt || !needsTranslation(txt)) return;
            const ck = cacheKey('thought', txt);
            if (!state.cache.has(ck) && !st.inFlightSet.has(ck)) {
              translateThoughtBatch(panelEl, sourceRoot, st, trBody, [{ text: txt, ck }]);
            }
          }, 950);
        }
      }
    }
  }

  // ---- 还原被关闭模块（或卸载时全部还原）----

  function restoreNodes(forceAll) {
    for (const [node, rec] of state.textNodeRecords.entries()) {
      if (!node || !node.isConnected) {
        state.textNodeRecords.delete(node);
        continue;
      }
      if (forceAll || !isKindEnabled(rec.kind)) {
        if (node.nodeValue === rec.trWithSpace) {
          node.nodeValue = rec.origRaw;
        }
        state.textNodeRecords.delete(node);
      }
    }

    if (forceAll || !isKindEnabled('thought')) {
      for (const panel of state.thoughtPanels) {
        if (!panel || !panel.isConnected) {
          state.thoughtPanels.delete(panel);
          continue;
        }
        const sourceRoot = panel.firstElementChild;
        if (sourceRoot && sourceRoot.getAttribute('data-agy-tr-ui') !== '1') {
          sourceRoot.style.display = '';
        }
        const trBody = panel.querySelector(':scope > [data-agy-tr-thought="1"]');
        if (trBody) {
          if (forceAll) trBody.remove();
          else trBody.style.display = 'none';
        }
        const st = state.thoughtStates.get(panel);
        if (st) st.showingTr = false;
      }
      if (forceAll) state.thoughtPanels.clear();
    }
  }

  // ---- 两阶段 DOM 扫描（只读收集 -> 批量写入）----

  function nearViewport(el) {
    if (!el || !el.isConnected) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) return false;
    const vh = window.innerHeight || document.documentElement.clientHeight || 900;
    return rect.bottom >= -160 && rect.top <= vh + 160;
  }

  function runDomScan() {
    if (!isDomTranslationActive() || document.visibilityState !== 'visible') return;

    const inlineTasks = [];
    const thoughtTasks = [];
    const seenNodes = new Set();
    const seenPanels = new Set();

    const pushInline = (tn, mod, kind) => {
      if (!tn || seenNodes.has(tn)) return;
      seenNodes.add(tn);
      inlineTasks.push([tn, mod, kind]);
    };

    if (state.mode === 'swarm') {
      if (isKindEnabled('swarm')) {
        const swarmSelectors = [
          '[data-testid="swarm-title"]',
          '[data-testid="swarm-meta"]',
          '[data-testid="swarm-overview"]',
          '[data-testid="swarm-overview-plain"]',
          '[data-testid="swarm-overview-status"]',
          '[data-testid="swarm-overview-notice"]',
          '[data-testid="swarm-feed"]',
          '[data-testid="swarm-members"]',
          '[data-testid="swarm-channel-tabs"]',
        ].join(', ');
        document.querySelectorAll(swarmSelectors).forEach((el) => {
          if (!nearViewport(el)) return;
          collectLeafTextNodes(el).forEach((tn) => pushInline(tn, 'swarm.board', 'swarm'));
        });
      }
    } else {
      // 1. 实时焦点 / 执行状态
      if (isKindEnabled('focus')) {
        document.querySelectorAll(
          '[data-testid="agent-loading"], [data-testid="ephemeral-tool-status"], [data-testid="side-question-tool-status"], [data-testid="side-question-waiting-status"], [data-testid="status-task-running"], [data-testid="idle-status-text"]'
        ).forEach((bar) => {
          if (!nearViewport(bar)) return;
          collectLeafTextNodes(bar).forEach((tn) => pushInline(tn, 'desktop.focus', 'focus'));
        });
      }

      // 2. 步骤计划列表项（静态的 step-plan-chip 如 "4/4 steps" 留给静态汉化）
      if (isKindEnabled('step_plan')) {
        document.querySelectorAll('[data-testid="step-plan-item"]').forEach((item) => {
          if (!nearViewport(item)) return;
          collectLeafTextNodes(item).forEach((tn) => pushInline(tn, 'desktop.step_plan', 'step_plan'));
        });
      }

      // 3. 思考过程正文 + AI 动态生成的工具组/单步摘要标题（固定 UI 模板词留给静态汉化）
      if (isKindEnabled('thought')) {
        // 3a. 动态工具组标题（排除 worked-for / thinking-trigger 等固定计时模板）
        document.querySelectorAll(
          '[data-testid="tool-group-collapsible"], [data-testid="progress-updates-collapsible"], [data-testid="subagent-group-collapsible"]'
        ).forEach((btn) => {
          if (btn.hasAttribute('aria-haspopup')) return;
          if (!nearViewport(btn)) return;
          collectLeafTextNodes(btn).forEach((tn) => pushInline(tn, 'desktop.tool_title', 'tool_title'));
        });

        // 3b. 动态单步工具摘要行（兼容新旧容器与 shimmer-text-content 拆行结构，严格排除静态模板与回复正文）
        document.querySelectorAll(
          '[data-testid="agent-response"] .shimmer-text-content, [data-testid="agent-response"] .group.flex.w-full.min-w-0.items-center.min-h-8, [data-testid="agent-response"] button[aria-expanded]:not([aria-haspopup])'
        ).forEach((row) => {
          if (row.hasAttribute('aria-haspopup')) return;
          const tid = row.getAttribute('data-testid') || '';
          if (
            tid === 'step-plan-chip'
            || tid === 'markdown-table-menu'
            || tid === 'thinking-collapsible-trigger'
            || tid === 'worked-for-collapsible'
          ) return;
          if (row.closest('[data-testid="thinking-collapsible-trigger"], [data-testid="worked-for-collapsible"], [data-testid="system-message-row"], [data-testid="planner-response-text"], [data-testid="user-message"], [data-testid="agent-message-bubble"], [data-testid="turn-cards-container"], [data-testid="changed-files-card"], [data-testid="artifact-card"], [data-testid="bubble-artifact-card"], .context-scope-mention, pre, code')) return;
          if (row.querySelector('pre, code')) return;
          const txt = (row.textContent || '').trim();
          if (!txt || txt.length > 240) return;
          if (!nearViewport(row)) return;
          collectLeafTextNodes(row).forEach((tn) => pushInline(tn, 'desktop.step_header', 'tool_title'));
        });

        document.querySelectorAll('[data-testid="browser-subagent-step"], [data-testid="browser-subagent-thinking"], [data-testid="subagent-node"]').forEach((node) => {
          if (!nearViewport(node)) return;
          collectLeafTextNodes(node).forEach((tn) => pushInline(tn, 'desktop.subagent', 'subagent'));
        });

        // 只要思考面板处于展开态即无条件自动翻译（折叠态正文则由后台预翻译至共享缓存）
        document.querySelectorAll('[data-testid="thinking-collapsible-trigger"]').forEach((btn) => {
          if (btn.getAttribute('aria-expanded') !== 'true') return;
          const panel = findThinkingPanel(btn);
          if (!panel || seenPanels.has(panel)) return;
          seenPanels.add(panel);
          const trigTxt = (btn.textContent || '').trim();
          const isStreaming = /思考中|思考\\s*\\d|Thinking/i.test(trigTxt);
          thoughtTasks.push([panel, true, isStreaming]);
        });
      }
    }

    for (let i = 0; i < inlineTasks.length; i += 1) {
      queueInlineTextNode(inlineTasks[i][0], inlineTasks[i][1], inlineTasks[i][2]);
    }
    for (let i = 0; i < thoughtTasks.length; i += 1) {
      ensureThoughtPanel(thoughtTasks[i][0], thoughtTasks[i][1], thoughtTasks[i][2]);
    }
  }

  function scheduleDomScan() {
    if (!isDomTranslationActive()) return;
    if (state.scanScheduled || state.scanTimer) return;
    const elapsed = Date.now() - state.lastScanAt;
    if (elapsed < 220) {
      state.scanTimer = setTimeout(() => {
        state.scanTimer = null;
        scheduleDomScan();
      }, 220 - elapsed);
      return;
    }
    state.scanScheduled = true;
    requestAnimationFrame(() => {
      state.scanScheduled = false;
      state.lastScanAt = Date.now();
      runDomScan();
    });
  }

  // ---- Observer 与生命周期钩子 ----

  const domObserver = new MutationObserver((mutations) => {
    if (!isDomTranslationActive()) {
      syncObserver();
      return;
    }
    let hasExternal = false;
    for (let i = 0; i < mutations.length; i += 1) {
      const m = mutations[i];
      const t = m.target;
      if (t && t.nodeType === 3) {
        const rec = state.textNodeRecords.get(t);
        if (rec && t.nodeValue === rec.trWithSpace) continue;
      }
      if (t && t.nodeType === 1 && t.closest && t.closest('[data-agy-tr-ui="1"]')) continue;
      hasExternal = true;
      break;
    }
    if (hasExternal) {
      reportActiveConversationIfChanged();
      scheduleDomScan();
    }
  });

  function syncObserver() {
    const active = isDomTranslationActive();
    if (active && !state.observerActive) {
      domObserver.observe(document.documentElement, {
        childList: true,
        subtree: true,
        characterData: true,
        attributes: true,
        attributeFilter: ['aria-expanded'],
      });
      state.observerActive = true;
    } else if (!active && state.observerActive) {
      domObserver.disconnect();
      state.observerActive = false;
    }
  }

  let scrollTimer = null;
  const onScroll = () => {
    if (isDomTranslationActive() && !scrollTimer) {
      scrollTimer = setTimeout(() => {
        scrollTimer = null;
        scheduleDomScan();
      }, 260);
    }
  };

  const onVisibility = () => {
    if (document.visibilityState === 'visible') {
      reportActiveConversationIfChanged();
      if (isDomTranslationActive()) scheduleDomScan();
    }
  };

  const onPopState = () => {
    reportActiveConversationIfChanged();
    if (isDomTranslationActive()) scheduleDomScan();
  };

  document.addEventListener('scroll', onScroll, { capture: true, passive: true });
  document.addEventListener('visibilitychange', onVisibility);
  window.addEventListener('popstate', onPopState, { passive: true });

  // ---- Sidecar 远控接口 ----

  window.__agyInlineTranslateApplyConfig = (nextConfig) => {
    const prevLang = state.config?.targetLang;
    state.config = nextConfig || state.config;
    if (prevLang && prevLang !== state.config.targetLang) {
      restoreNodes(true);
      state.cache.clear();
    } else {
      restoreNodes(false);
    }
    state.failedUntil.clear();
    syncObserver();
    reportActiveConversationIfChanged();
    if (isDomTranslationActive()) scheduleDomScan();
  };

  window.__agyInlineTranslateClearCache = () => {
    state.cache.clear();
    state.failedUntil.clear();
    restoreNodes(true);
    if (isDomTranslationActive()) scheduleDomScan();
  };

  window.__agyInlineTranslateTeardown = () => {
    state.tearingDown = true;
    domObserver.disconnect();
    state.observerActive = false;
    document.removeEventListener('scroll', onScroll, { capture: true });
    document.removeEventListener('visibilitychange', onVisibility);
    window.removeEventListener('popstate', onPopState);
    if (state.flushTimer) clearTimeout(state.flushTimer);
    if (state.scanTimer) clearTimeout(state.scanTimer);
    if (scrollTimer) clearTimeout(scrollTimer);
    restoreNodes(true);
    delete window.__AGY_INLINE_TRANSLATE_ACTIVE__;
    delete window.__AGY_INLINE_TRANSLATE_VERSION__;
  };

  syncObserver();
  reportActiveConversationIfChanged();
  if (isDomTranslationActive()) scheduleDomScan();
})();`;
}
