/**
 * wiki-bridge.mjs —— 把 Wiki 知识库注入接到大肥鱼回复链路的桥（薄层）。
 *
 * 默认关闭：只有 stateDir/wiki-injection.json 存在且 enabled !== false 且带 wikiRoot + modulePath 时才动态加载 Wiki 模块。
 * 是否真的进 prompt 由 Wiki 根下的 state/injection.json 决定：
 *   - 缺失 / enabled=false            → 不读库、不写影子、不注入；
 *   - enabled=true, shadowOnly=true   → 只写影子记录，返回空串（不进 prompt）；
 *   - enabled=true, shadowOnly=false  → 过相关性门槛的片段才会返回并进 prompt。
 * 任何异常都吞掉并返回空串：知识库故障绝不能阻断回复。
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const WIKI_BRIDGE_CONFIG = 'wiki-injection.json';

export function readWikiBridgeConfig(stateDir) {
  try {
    const raw = fs.readFileSync(path.join(stateDir, WIKI_BRIDGE_CONFIG), 'utf8');
    const cfg = JSON.parse(raw);
    if (cfg?.enabled === false) return null;
    if (!cfg?.wikiRoot || !cfg?.modulePath) return null;
    return cfg;
  } catch {
    return null;
  }
}

export function wikiQueryFromMessages(messages, limit = 4) {
  const incoming = (Array.isArray(messages) ? messages : []).filter((item) => item?.sender === 'incoming').slice(-limit);
  return incoming
    .map((item) => [item.text || '', item.media?.title || '', item.media?.summary || '', item.reference?.text || ''].join(' '))
    .join('\n')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 800);
}

/**
 * 计算本轮 Wiki 注入文本（可能为空串）。永不抛错。
 * @returns {Promise<string>}
 */
export async function wikiInjectionFor({ stateDir, query, source = 'chat-reply', log = () => {} } = {}) {
  const cfg = readWikiBridgeConfig(stateDir);
  if (!cfg) return '';
  try {
    const text = String(query || '').trim();
    if (!text) return '';
    const stat = fs.statSync(cfg.modulePath);
    const moduleUrl = pathToFileURL(cfg.modulePath).href + `?mtime=${stat.mtimeMs}`;
    const wiki = await import(moduleUrl);
    const result = await wiki.composeInjection(cfg.wikiRoot, { query: text, budget: Number(cfg.budget) || 1000, now: new Date() });
    if (result && result.reason !== 'switch-off' && result.reason !== 'empty-query' && result.reason !== 'wiki-unavailable') {
      try {
        await wiki.recordInjectionShadow(cfg.wikiRoot, result, { source, now: new Date() });
      } catch (err) {
        log('wiki.shadow_write_failed', { message: String(err?.message ?? err).slice(0, 160) });
      }
    }
    if (result?.injected === true) {
      log('wiki.injected', { hitIds: result.hitIds, tokens: result.tokens, intent: result.intent });
      return wiki.formatForPrompt(result);
    }
    return '';
  } catch (err) {
    log('wiki.bridge_failed', { message: String(err?.message ?? err).slice(0, 160) });
    return '';
  }
}
