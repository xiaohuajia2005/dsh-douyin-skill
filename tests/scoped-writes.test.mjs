// tests/scoped-writes.test.mjs —— 受限写入通道（2026-12-15 第二轮）
// 好友画像 / 会话记忆 / 自己的兴趣记录走受限范围校验，不被通用 memory-write 人工令牌拦住；
// 通用跨应用共享记忆写入仍必须有一次人工令牌。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  APPROVAL_FILE, APPROVAL_KINDS, SCOPED_WRITE_KINDS,
  authorizeScopedWrite, describeScopedWriteKinds,
  issueApproval, consumeApproval,
} from '../service/approval-tokens.mjs';

const RECIPIENT = `conv:${'a'.repeat(64)}`;
const OTHER = `conv:${'b'.repeat(64)}`;
const EVIDENCE = `video:${'c'.repeat(64)}`;
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'scoped-writes-'));

test('S1 三个受限 kind 已拆出，且不属于人工令牌类型', () => {
  assert.deepEqual(Object.keys(SCOPED_WRITE_KINDS).sort(), ['friend-profile', 'interest-record', 'session-memory']);
  for (const kind of Object.keys(SCOPED_WRITE_KINDS)) {
    assert.equal(Object.hasOwn(APPROVAL_KINDS, kind), false);
    const stateDir = tmp();
    assert.throws(() => issueApproval({ stateDir, kind }), /未知的人工确认类型/);
    assert.equal(consumeApproval({ stateDir, kind }).ok, false);
  }
  const text = describeScopedWriteKinds();
  assert.match(text, /friend-profile/);
  assert.match(text, /session-memory/);
  assert.match(text, /interest-record/);
});

test('S2 当前好友画像/会话记忆可走受限通道，且不创建人工令牌文件', () => {
  const stateDir = tmp();
  for (const kind of ['friend-profile', 'session-memory']) {
    const gate = authorizeScopedWrite({ kind, scope: { recipientId: RECIPIENT, currentRecipientId: RECIPIENT } });
    assert.equal(gate.ok, true);
    assert.equal(gate.channel, 'scoped');
    assert.equal(gate.scope.recipientId, RECIPIENT);
  }
  assert.equal(fs.existsSync(path.join(stateDir, APPROVAL_FILE)), false);
});

test('S3 跨收件人或缺少当前会话时拒绝写入', () => {
  for (const kind of ['friend-profile', 'session-memory']) {
    const cross = authorizeScopedWrite({ kind, scope: { recipientId: OTHER, currentRecipientId: RECIPIENT } });
    assert.equal(cross.ok, false);
    assert.equal(cross.code, 'CROSS_RECIPIENT_REJECTED');
    assert.equal(cross.humanActionRequired, false);
    for (const scope of [
      {},
      { recipientId: 'bad-id', currentRecipientId: 'bad-id' },
      { recipientId: RECIPIENT },
      { currentRecipientId: RECIPIENT },
    ]) {
      const gate = authorizeScopedWrite({ kind, scope });
      assert.equal(gate.ok, false);
      assert.equal(gate.code, 'SCOPED_WRITE_SCOPE');
    }
  }
});

test('S4 兴趣记录只放行已登记证据 + 合法来源', () => {
  for (const source of ['api', 'dsh']) {
    const gate = authorizeScopedWrite({ kind: 'interest-record', scope: { evidenceId: EVIDENCE, source } });
    assert.equal(gate.ok, true);
    assert.deepEqual(gate.scope, { evidenceId: EVIDENCE, source });
  }
  for (const scope of [
    {},
    { evidenceId: 'video:short', source: 'dsh' },
    { evidenceId: EVIDENCE, source: 'other' },
    { evidenceId: EVIDENCE },
  ]) {
    const gate = authorizeScopedWrite({ kind: 'interest-record', scope });
    assert.equal(gate.ok, false);
    assert.equal(gate.code, 'SCOPED_WRITE_SCOPE');
  }
});

test('S5 未知受限 kind 拒绝；通用 memory-write 人工令牌路径保持原样', () => {
  const unknown = authorizeScopedWrite({ kind: 'cross-app-overwrite', scope: {} });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.code, 'SCOPED_WRITE_UNKNOWN');
  const stateDir = tmp();
  issueApproval({ stateDir, kind: 'memory-write', now: 1_000_000 });
  const ok = consumeApproval({ stateDir, kind: 'memory-write', now: 1_000_100 });
  assert.equal(ok.ok, true);
  assert.equal(ok.kind, 'memory-write');
  // 受限 kind 不会因为存在人工令牌文件而被放行或消耗令牌。
  const token = issueApproval({ stateDir, kind: 'forward', payload: { recipientId: RECIPIENT }, now: 1_000_000 });
  assert.equal(authorizeScopedWrite({ kind: 'friend-profile', scope: { recipientId: RECIPIENT, currentRecipientId: RECIPIENT } }).ok, true);
  assert.equal(consumeApproval({ stateDir, kind: 'forward', match: { recipientId: RECIPIENT }, now: 1_000_200 }).tokenId, token.id);
});
