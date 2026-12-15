// service/approval-tokens.mjs —— 一次性人工确认令牌（待审批队列的本机最小实现）
//
// 背景（2026-12-15 审计）：core.mjs 原来对 douyin_forward_video 直接传 humanAuthorized:true，
// 等于模型调用工具即等同本机人工确认。启动私信服务和写跨应用记忆也没有人工确认环节。
// 这里把「人工」落成一个只能由本机终端签发的短期一次性令牌：
//   - 签发入口只有 CLI（approve-action.mjs），工具调用方拿不到；模型没有终端工具。
//   - 每个令牌只允许消费一次，10 分钟过期（上限 1 小时），用后即废。
//   - 消费时按 payload 核对（转发必须核对收件人），不匹配不消耗、不通过。
//   - 文件损坏按「没有令牌」处理（fail-closed），不会误放行。
//
// 未消费的令牌留在文件里也没关系：过期即失效，读取时会顺手清掉。

import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

export const APPROVAL_FILE = 'human-approvals.json';
export const APPROVAL_TTL_MS = 10 * 60_000;
export const APPROVAL_MAX_TTL_MS = 60 * 60_000;
export const APPROVAL_MAX_PENDING = 50;

export const APPROVAL_KINDS = Object.freeze({
  forward: '转发作品给好友',
  'chat-start': '启动私信自动回复服务',
  'memory-write': '写入跨应用共享记忆',
});

// 2026-12-15 第二轮：受限写入通道（不是人工令牌，也不由 CLI 签发）。
// 只允许宿主在限定范围内自动写「当前好友自己的画像 / 当前会话记忆 / 自己的观看兴趣」，
// 不能借它写任意跨应用共享记忆或别的收件人。三类写入各自有明确 kind 和范围校验。
export const SCOPED_WRITE_KINDS = Object.freeze({
  'friend-profile': '更新当前好友画像（仅限当前 recipient）',
  'session-memory': '更新当前好友的会话记忆（仅限当前 recipient）',
  'interest-record': '按已核对的作品证据更新自己的兴趣',
});
export const RECIPIENT_ID_PATTERN = /^conv:[a-f0-9]{64}$/;
export const EVIDENCE_ID_PATTERN = /^video:[a-f0-9]{64}$/;

export function authorizeScopedWrite({ kind, scope = {} } = {}) {
  if (!Object.hasOwn(SCOPED_WRITE_KINDS, kind)) {
    return { ok: false, code: 'SCOPED_WRITE_UNKNOWN', humanActionRequired: false, reason: `未知的受限写入类型：${String(kind)}。` };
  }
  if (kind === 'interest-record') {
    const evidenceId = typeof scope?.evidenceId === 'string' ? scope.evidenceId : '';
    const source = typeof scope?.source === 'string' ? scope.source : '';
    if (!EVIDENCE_ID_PATTERN.test(evidenceId)) {
      return { ok: false, code: 'SCOPED_WRITE_SCOPE', humanActionRequired: false, reason: '兴趣记录必须引用本机已登记的作品证据（evidenceId）。' };
    }
    if (!['api', 'dsh'].includes(source)) {
      return { ok: false, code: 'SCOPED_WRITE_SCOPE', humanActionRequired: false, reason: '兴趣记录来源必须是 api 或 dsh。' };
    }
    return { ok: true, kind, channel: 'scoped', scope: { evidenceId, source } };
  }
  const recipientId = typeof scope?.recipientId === 'string' ? scope.recipientId : '';
  const currentRecipientId = typeof scope?.currentRecipientId === 'string' ? scope.currentRecipientId : '';
  if (!RECIPIENT_ID_PATTERN.test(recipientId) || !RECIPIENT_ID_PATTERN.test(currentRecipientId)) {
    return { ok: false, code: 'SCOPED_WRITE_SCOPE', humanActionRequired: false, reason: '当前好友写入必须有合法的 recipientId 与当前会话 recipientId。' };
  }
  if (recipientId !== currentRecipientId) {
    return { ok: false, code: 'CROSS_RECIPIENT_REJECTED', humanActionRequired: false, reason: '不能借当前会话通道写入其他好友的资料。' };
  }
  return { ok: true, kind, channel: 'scoped', scope: { recipientId } };
}

export function describeScopedWriteKinds() {
  return Object.entries(SCOPED_WRITE_KINDS).map(([kind, label]) => `${kind}：${label}`).join('\n');
}

const isKind = (kind) => typeof kind === 'string' && Object.hasOwn(APPROVAL_KINDS, kind);

const payloadOf = (value) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const out = {};
  for (const [key, raw] of Object.entries(value)) {
    if (typeof key !== 'string' || !/^[A-Za-z][A-Za-z0-9_-]{0,40}$/.test(key)) continue;
    if (typeof raw !== 'string' && typeof raw !== 'number' && typeof raw !== 'boolean') continue;
    out[key] = String(raw).slice(0, 500);
  }
  return out;
};

const empty = () => ({ version: 1, tokens: [] });

export function readApprovals({ stateDir, file } = {}) {
  const target = file || path.join(stateDir, APPROVAL_FILE);
  try {
    const raw = JSON.parse(fs.readFileSync(target, 'utf8'));
    if (!raw || raw.version !== 1 || !Array.isArray(raw.tokens)) return empty();
    const tokens = raw.tokens.filter((item) => item && typeof item.id === 'string' && isKind(item.kind)
      && typeof item.expiresAt === 'string' && (item.usedAt === null || typeof item.usedAt === 'string'));
    return { version: 1, tokens };
  } catch {
    return empty();
  }
}

function save(file, state) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    fs.renameSync(temporary, file);
  } finally {
    try { fs.unlinkSync(temporary); } catch { /* 已改名或从未创建 */ }
  }
}

export function issueApproval({ stateDir, kind, payload = {}, ttlMs = APPROVAL_TTL_MS, now = Date.now(), file } = {}) {
  if (!stateDir && !file) throw new Error('人工确认令牌需要状态目录。');
  if (!isKind(kind)) throw new Error(`未知的人工确认类型：${String(kind)}。可用：${Object.keys(APPROVAL_KINDS).join('、')}。`);
  const ttl = Math.max(10_000, Math.min(Number.isFinite(Number(ttlMs)) ? Number(ttlMs) : APPROVAL_TTL_MS, APPROVAL_MAX_TTL_MS));
  const target = file || path.join(stateDir, APPROVAL_FILE);
  const state = readApprovals({ file: target });
  const issuedAt = new Date(now);
  state.tokens = state.tokens
    .filter((item) => Date.parse(item.expiresAt) > now && !item.usedAt)
    .slice(-(APPROVAL_MAX_PENDING - 1));
  const token = {
    id: randomBytes(8).toString('hex'),
    kind,
    payload: payloadOf(payload),
    issuedAt: issuedAt.toISOString(),
    expiresAt: new Date(now + ttl).toISOString(),
    usedAt: null,
  };
  state.tokens.push(token);
  save(target, state);
  return token;
}

const payloadMatches = (payload, match) => {
  if (!match || typeof match !== 'object') return true;
  for (const [key, wanted] of Object.entries(match)) {
    if (wanted === undefined) continue;
    if (String(payload?.[key] ?? '') !== String(wanted)) return false;
  }
  return true;
};

// 返回 { ok, tokenId?, reason? }。只在命中且未用过时消耗令牌；不匹配不消耗。
export function consumeApproval({ stateDir, kind, match, now = Date.now(), file } = {}) {
  if (!stateDir && !file) throw new Error('人工确认令牌需要状态目录。');
  if (!isKind(kind)) return { ok: false, reason: `未知的人工确认类型：${String(kind)}。` };
  const target = file || path.join(stateDir, APPROVAL_FILE);
  const state = readApprovals({ file: target });
  const live = state.tokens.filter((item) => !item.usedAt && Date.parse(item.expiresAt) > now);
  const hit = live.find((item) => item.kind === kind && payloadMatches(item.payload, match));
  if (!hit) {
    const anyKind = live.some((item) => item.kind === kind);
    return {
      ok: false,
      reason: anyKind ? '有同类型人工确认令牌，但参数不匹配。' : '没有可用的人工确认令牌（或已过期/已使用）。',
    };
  }
  hit.usedAt = new Date(now).toISOString();
  state.tokens = state.tokens.filter((item) => !item.usedAt && Date.parse(item.expiresAt) > now).slice(-APPROVAL_MAX_PENDING);
  save(target, state);
  return { ok: true, tokenId: hit.id, kind, payload: hit.payload };
}

export function describeApprovalKinds() {
  return Object.entries(APPROVAL_KINDS).map(([kind, label]) => `${kind}：${label}`).join('\n');
}
