/**
 * Antigravity 官方公开 ConversationService 客户端。
 *
 * 设计缘由：
 * - 严格只调用官方公开 Connect HTTP+JSON 接口：
 *   /product.v1.ConversationService/{ListConversations,GetConversation,UpdateConversation}
 * - 使用 node:http 与宿主注入的 ANTIGRAVITY_LS_ADDRESS / ANTIGRAVITY_CSRF_TOKEN 通信。
 */
import { request as httpRequest } from 'node:http';

const SERVICE_PREFIX = '/product.v1.ConversationService/';
const MAX_RPC_RESPONSE_BYTES = 8 * 1024 * 1024;

function parseHostPort(address) {
  const clean = String(address || '').trim();
  if (!clean) return null;
  const idx = clean.lastIndexOf(':');
  if (idx <= 0) return null;
  const host = clean.slice(0, idx).replace(/^\[|\]$/g, '');
  const port = Number.parseInt(clean.slice(idx + 1), 10);
  if (!host || !Number.isInteger(port) || port <= 0 || port > 65535) return null;
  return { host, port };
}

export class ConversationApiClient {
  constructor({
    address = process.env.ANTIGRAVITY_LS_ADDRESS,
    csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN,
    timeoutMs = 8000,
  } = {}) {
    this.address = String(address || '').trim();
    this.csrfToken = String(csrfToken || '').trim();
    this.timeoutMs = timeoutMs;
  }

  isConfigured() {
    return Boolean(parseHostPort(this.address) && this.csrfToken);
  }

  call(method, body = {}) {
    const endpoint = parseHostPort(this.address);
    if (!endpoint || !this.csrfToken) {
      return Promise.reject(new Error('缺少 ANTIGRAVITY_LS_ADDRESS 或 ANTIGRAVITY_CSRF_TOKEN'));
    }

    const payload = Buffer.from(JSON.stringify(body), 'utf8');
    return new Promise((resolve, reject) => {
      let settled = false;
      let deadlineTimer = null;
      const finish = (fn, val) => {
        if (settled) return;
        settled = true;
        if (deadlineTimer) clearTimeout(deadlineTimer);
        fn(val);
      };

      const req = httpRequest({
        hostname: endpoint.host,
        port: endpoint.port,
        path: `${SERVICE_PREFIX}${method}`,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Connect-Protocol-Version': '1',
          'x-antigravity-csrf-token': this.csrfToken,
          'Content-Length': payload.length,
        },
      }, (res) => {
        const chunks = [];
        let totalBytes = 0;
        res.on('data', (chunk) => {
          totalBytes += chunk.length;
          if (totalBytes > MAX_RPC_RESPONSE_BYTES) {
            res.destroy();
            finish(reject, new Error(`ConversationService/${method} 响应超限`));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if (res.statusCode !== 200) {
            finish(reject, new Error(`ConversationService/${method} 失败 (HTTP ${res.statusCode}): ${text.slice(0, 180)}`));
            return;
          }
          try {
            finish(resolve, text ? JSON.parse(text) : {});
          } catch {
            finish(reject, new Error(`ConversationService/${method} 返回非 JSON`));
          }
        });
        res.on('error', (err) => finish(reject, err));
      });

      deadlineTimer = setTimeout(() => {
        req.destroy(new Error(`ConversationService/${method} 超时`));
        finish(reject, new Error(`ConversationService/${method} 超时`));
      }, this.timeoutMs);

      req.on('error', (err) => finish(reject, err));
      req.end(payload);
    });
  }

  listConversations({ pageSize = 30, includeArchived = false } = {}) {
    return this.call('ListConversations', { pageSize, includeArchived });
  }

  updateTitle(conversationId, title) {
    return this.call('UpdateConversation', {
      conversationId,
      annotations: { title },
    });
  }
}
