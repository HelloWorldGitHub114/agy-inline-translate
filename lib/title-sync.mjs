/**
 * 新建英文对话标题自动翻译服务。
 *
 * 设计缘由：
 * - 开启瞬间记录当前已有会话 ID 基线快照，绝不改写开启前的历史会话标题；
 * - 发现开启后新建的英文标题时，调用当前主翻译引擎译成目标语言并通过官方 ConversationService 写回；
 * - 若发现用户后续手动修改了已翻译过的标题，自动标记锁定，永不覆盖用户手改标题。
 */
import { readJsonSafe, writeJsonAtomic } from './paths.mjs';
import { needsTranslation } from './text-guard.mjs';

const MAX_RECORDED_IDS = 1500;
const POLL_INTERVAL_MS = 18_000;

export class TitleSyncService {
  constructor({ apiClient, translator, getConfig, statePath } = {}) {
    this.apiClient = apiClient;
    this.translator = translator;
    this.getConfig = getConfig;
    this.statePath = statePath;
    this.timer = null;
    this.running = false;
    this.state = this.loadState();
  }

  loadState() {
    const raw = readJsonSafe(this.statePath, null);
    return {
      baselineInitialized: Boolean(raw?.baselineInitialized),
      baselineIds: Array.isArray(raw?.baselineIds) ? raw.baselineIds.slice(-MAX_RECORDED_IDS) : [],
      translatedMap: raw?.translatedMap && typeof raw.translatedMap === 'object' ? raw.translatedMap : {},
      lockedIds: Array.isArray(raw?.lockedIds) ? raw.lockedIds.slice(-MAX_RECORDED_IDS) : [],
    };
  }

  saveState() {
    if (!this.statePath) return;
    try {
      writeJsonAtomic(this.statePath, {
        baselineInitialized: this.state.baselineInitialized,
        baselineIds: this.state.baselineIds.slice(-MAX_RECORDED_IDS),
        translatedMap: this.state.translatedMap,
        lockedIds: this.state.lockedIds.slice(-MAX_RECORDED_IDS),
      });
    } catch {}
  }

  async snapshotBaseline() {
    if (!this.apiClient?.isConfigured()) return;
    try {
      const resp = await this.apiClient.listConversations({ pageSize: 50, includeArchived: true });
      const list = Array.isArray(resp?.conversations) ? resp.conversations : [];
      const ids = new Set(this.state.baselineIds);
      for (const conv of list) {
        const id = String(conv?.conversationId || conv?.id || '').trim();
        if (id) ids.add(id);
      }
      this.state.baselineIds = [...ids].slice(-MAX_RECORDED_IDS);
      this.state.baselineInitialized = true;
      this.saveState();
    } catch {}
  }

  async onToggleChanged(enabled) {
    if (enabled) {
      await this.snapshotBaseline();
      this.start();
    } else {
      this.stop();
    }
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => {
      this.tick().catch(() => {});
    }, POLL_INTERVAL_MS);
    if (typeof this.timer.unref === 'function') this.timer.unref();
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async tick() {
    if (this.running) return;
    const config = this.getConfig();
    if (!config?.toggles?.title) return;
    if (!this.apiClient?.isConfigured()) return;

    this.running = true;
    try {
      if (!this.state.baselineInitialized) {
        await this.snapshotBaseline();
        return;
      }

      const resp = await this.apiClient.listConversations({ pageSize: 25, includeArchived: false });
      const list = Array.isArray(resp?.conversations) ? resp.conversations : [];
      const baselineSet = new Set(this.state.baselineIds);
      const lockedSet = new Set(this.state.lockedIds);
      const candidates = [];

      for (const conv of list) {
        const id = String(conv?.conversationId || conv?.id || '').trim();
        if (!id || baselineSet.has(id) || lockedSet.has(id)) continue;

        const title = String(conv?.annotations?.title || conv?.title || '').trim();
        if (!title) continue;

        // 如果之前已经翻译过，且当前标题与我们写入的译文不同，说明用户手动改名，锁定保护
        const prev = this.state.translatedMap[id];
        if (prev) {
          if (title !== prev.translated) {
            lockedSet.add(id);
          }
          continue;
        }

        if (!needsTranslation(title, config.targetLang)) {
          // 本来就是目标语言标题，纳入基线避免重复判断
          baselineSet.add(id);
          continue;
        }

        candidates.push({ id, text: title });
      }

      this.state.baselineIds = [...baselineSet].slice(-MAX_RECORDED_IDS);
      this.state.lockedIds = [...lockedSet].slice(-MAX_RECORDED_IDS);

      if (candidates.length === 0) {
        this.saveState();
        return;
      }

      const batch = candidates.slice(0, 8);
      const res = await this.translator.translateBatch({
        module: 'title.auto',
        kind: 'title',
        items: batch,
      });

      for (const item of batch) {
        const tr = String(res.translations?.[item.id] || '').trim().replace(/^["'“”《》]+|["'“”《》]+$/g, '').slice(0, 100);
        if (!tr || tr === item.text) continue;
        try {
          await this.apiClient.updateTitle(item.id, tr);
          this.state.translatedMap[item.id] = {
            source: item.text,
            translated: tr,
            updatedAt: new Date().toISOString(),
          };
        } catch {}
      }
      this.saveState();
    } finally {
      this.running = false;
    }
  }
}
