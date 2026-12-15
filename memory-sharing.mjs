// memory-sharing.mjs —— 跨应用记忆进入抖音私信的共享策略
//
// 2026-12-15 审计：默认只共享提炼后的确认事实；原始 QQ 群历史（qq-history / observed-history）
// 必须逐来源显式 opt-in；私聊、内部参考等敏感来源一律不进私信提示词。
// 策略文件：<stateDir>/memory-sharing-policy.json
//   { "version": 1, "confirmedFacts": true, "qqHistorySources": ["group"] }
// qqHistorySources 可写来源标识（metadata.sourceKey / conversationKey / sourceId / sourceType），
// 默认为空数组 = 原始 QQ 历史一条都不共享；文件损坏按"全不共享"处理（fail-closed）。

import fs from 'node:fs';
import path from 'node:path';

export const MEMORY_SHARING_FILE = 'memory-sharing-policy.json';
export const MEMORY_SHARING_DEFAULTS = Object.freeze({ version: 1, confirmedFacts: true, qqHistorySources: Object.freeze([]) });

export function readMemorySharingPolicy({ stateDir } = {}) {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(stateDir, MEMORY_SHARING_FILE), 'utf8'));
    if (!raw || raw.version !== 1) throw new Error('bad version');
    const confirmedFacts = raw.confirmedFacts !== false;
    const sources = Array.isArray(raw.qqHistorySources) ? raw.qqHistorySources.filter((item) => typeof item === 'string' && item.trim()).map((item) => item.trim()) : [];
    return { version: 1, confirmedFacts, qqHistorySources: sources };
  } catch (error) {
    if (error?.code === 'ENOENT') return { version: 1, confirmedFacts: true, qqHistorySources: [] };
    return { version: 1, confirmedFacts: false, qqHistorySources: [] };
  }
}

export function memorySourceKeys(item) {
  const meta = item?.metadata && typeof item.metadata === 'object' ? item.metadata : {};
  const keys = [];
  for (const field of ['sourceKey', 'conversationKey', 'sourceId', 'sourceType']) {
    if (typeof meta[field] === 'string' && meta[field].trim()) keys.push(meta[field].trim());
  }
  if (typeof item?.sourceKey === 'string' && item.sourceKey.trim()) keys.push(item.sourceKey.trim());
  return keys;
}

export function isMemoryShareable(item, policy = MEMORY_SHARING_DEFAULTS) {
  if (!item || typeof item !== 'object' || typeof item.content !== 'string' || !item.content.trim()) return false;
  const meta = item.metadata && typeof item.metadata === 'object' ? item.metadata : {};
  const sensitive = meta.sourceType === 'private' || meta.privacy === 'internal-reference'
    || meta.sensitive === true || String(meta.visibility || '').startsWith('private');
  if (sensitive) return false;
  if (item.origin === 'video') return true;
  if (item.origin === 'qq') return item.status === 'confirmed' && policy?.confirmedFacts !== false;
  if (item.origin === 'qq-history') {
    if (item.status !== 'observed-history' && item.status !== 'confirmed') return false;
    const optIn = Array.isArray(policy?.qqHistorySources) ? policy.qqHistorySources : [];
    if (!optIn.length) return false;
    return memorySourceKeys(item).some((key) => optIn.includes(key));
  }
  return false;
}
