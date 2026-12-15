// tests/approval-tokens.test.mjs —— 一次性人工确认令牌（2026-12-15 审计）
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  APPROVAL_FILE, APPROVAL_TTL_MS, APPROVAL_MAX_TTL_MS,
  readApprovals, issueApproval, consumeApproval, describeApprovalKinds,
} from '../service/approval-tokens.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'approval-tokens-'));
const RECIPIENT = `conv:${'a'.repeat(64)}`;

test('A1 签发的令牌只能消费一次', () => {
  const stateDir = tmp();
  const token = issueApproval({ stateDir, kind: 'chat-start', now: 1_000_000 });
  assert.equal(token.kind, 'chat-start');
  assert.equal(token.usedAt, null);
  assert.equal(Date.parse(token.expiresAt) - Date.parse(token.issuedAt), APPROVAL_TTL_MS);
  const first = consumeApproval({ stateDir, kind: 'chat-start', now: 1_000_000 + 5_000 });
  assert.equal(first.ok, true);
  assert.equal(first.tokenId, token.id);
  const second = consumeApproval({ stateDir, kind: 'chat-start', now: 1_000_000 + 6_000 });
  assert.equal(second.ok, false);
  assert.match(second.reason, /没有可用的人工确认令牌/);
});

test('A2 过期的令牌不能消费，也不会被当成有效令牌', () => {
  const stateDir = tmp();
  issueApproval({ stateDir, kind: 'memory-write', now: 1_000_000 });
  const late = consumeApproval({ stateDir, kind: 'memory-write', now: 1_000_000 + APPROVAL_TTL_MS + 1 });
  assert.equal(late.ok, false);
  // 同类型但参数不匹配不会消耗令牌：换正确参数仍能用。
  assert.equal(readApprovals({ stateDir }).tokens[0].usedAt, null);
});

test('A3 转发令牌按收件人核对，不匹配不消耗', () => {
  const stateDir = tmp();
  issueApproval({ stateDir, kind: 'forward', payload: { recipientId: RECIPIENT }, now: 2_000_000 });
  const wrong = consumeApproval({ stateDir, kind: 'forward', match: { recipientId: `conv:${'b'.repeat(64)}` }, now: 2_000_100 });
  assert.equal(wrong.ok, false);
  assert.match(wrong.reason, /参数不匹配/);
  const right = consumeApproval({ stateDir, kind: 'forward', match: { recipientId: RECIPIENT }, now: 2_000_200 });
  assert.equal(right.ok, true);
  assert.equal(right.payload.recipientId, RECIPIENT);
});

test('A4 类型不匹配不消耗其它类型的令牌', () => {
  const stateDir = tmp();
  issueApproval({ stateDir, kind: 'forward', payload: { recipientId: RECIPIENT }, now: 3_000_000 });
  const wrongKind = consumeApproval({ stateDir, kind: 'chat-start', now: 3_000_100 });
  assert.equal(wrongKind.ok, false);
  const right = consumeApproval({ stateDir, kind: 'forward', match: { recipientId: RECIPIENT }, now: 3_000_200 });
  assert.equal(right.ok, true);
});

test('A5 令牌文件损坏按没有令牌处理（fail-closed）', () => {
  const stateDir = tmp();
  fs.writeFileSync(path.join(stateDir, APPROVAL_FILE), '{ not json', 'utf8');
  const result = consumeApproval({ stateDir, kind: 'chat-start', now: 4_000_000 });
  assert.equal(result.ok, false);
  assert.deepEqual(readApprovals({ stateDir }), { version: 1, tokens: [] });
  // 损坏文件上也能重新签发，不会把坏数据当有效令牌。
  const token = issueApproval({ stateDir, kind: 'chat-start', now: 4_000_000 });
  assert.equal(consumeApproval({ stateDir, kind: 'chat-start', now: 4_000_100 }).tokenId, token.id);
});

test('A6 TTL 被限制在 10 秒到 1 小时之间；未知类型拒绝签发', () => {
  const stateDir = tmp();
  const long = issueApproval({ stateDir, kind: 'chat-start', ttlMs: 99 * 60_000, now: 5_000_000 });
  assert.equal(Date.parse(long.expiresAt) - Date.parse(long.issuedAt), APPROVAL_MAX_TTL_MS);
  const short = issueApproval({ stateDir, kind: 'chat-start', ttlMs: 1, now: 5_000_000 });
  assert.equal(Date.parse(short.expiresAt) - Date.parse(short.issuedAt), 10_000);
  assert.throws(() => issueApproval({ stateDir, kind: 'rm-rf', now: 5_000_000 }), /未知的人工确认类型/);
  assert.match(describeApprovalKinds(), /forward.*chat-start.*memory-write/s);
});
