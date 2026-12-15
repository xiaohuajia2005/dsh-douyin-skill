// tests/memory-sharing.test.mjs —— 跨应用记忆进入私信的共享策略（2026-12-15 审计 P1）
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  MEMORY_SHARING_FILE, readMemorySharingPolicy, isMemoryShareable, memorySourceKeys,
} from '../memory-sharing.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'memory-sharing-'));
const GROUP_POLICY = { version: 1, confirmedFacts: true, qqHistorySources: ['group:42'] };

test('M1 没有策略文件时：只共享确认事实，原始 QQ 历史来源为空', () => {
  const stateDir = tmp();
  assert.deepEqual(readMemorySharingPolicy({ stateDir }), { version: 1, confirmedFacts: true, qqHistorySources: [] });
});

test('M2 策略文件损坏时 fail-closed：什么都不共享', () => {
  const stateDir = tmp();
  fs.writeFileSync(path.join(stateDir, MEMORY_SHARING_FILE), '{not json', 'utf8');
  const policy = readMemorySharingPolicy({ stateDir });
  assert.equal(policy.confirmedFacts, false);
  assert.deepEqual(policy.qqHistorySources, []);
  assert.equal(isMemoryShareable({ origin: 'qq', status: 'confirmed', content: '喜欢猫' }, policy), false);
});

test('M3 确认过的事实与视频笔记可共享；未确认或空内容不共享', () => {
  assert.equal(isMemoryShareable({ origin: 'qq', status: 'confirmed', content: '对方养了一只叫团子的猫' }, GROUP_POLICY), true);
  assert.equal(isMemoryShareable({ origin: 'qq', status: 'observed-history', content: '群里说过的话' }, GROUP_POLICY), false);
  assert.equal(isMemoryShareable({ origin: 'video', content: '这条视频在讲做菜' }, GROUP_POLICY), true);
  assert.equal(isMemoryShareable({ origin: 'video', content: '   ' }, GROUP_POLICY), false);
  assert.equal(isMemoryShareable({ origin: 'unknown', content: 'x' }, GROUP_POLICY), false);
  assert.equal(isMemoryShareable(null, GROUP_POLICY), false);
});

test('M4 原始 QQ 历史默认不共享，必须逐来源显式 opt-in', () => {
  const observed = { origin: 'qq-history', status: 'observed-history', content: '群里聊过的话', metadata: { sourceKey: 'group:42', sourceType: 'group' } };
  const denied = { version: 1, confirmedFacts: true, qqHistorySources: [] };
  assert.equal(isMemoryShareable(observed, denied), false, '默认不共享原始历史');
  assert.equal(isMemoryShareable(observed, undefined), false);
  assert.equal(isMemoryShareable(observed, { version: 1, confirmedFacts: true, qqHistorySources: ['group:99'] }), false, '未命中的来源不共享');
  assert.equal(isMemoryShareable(observed, GROUP_POLICY), true, '显式命中 sourceKey 才共享');
  assert.equal(isMemoryShareable({ ...observed, metadata: { conversationKey: 'group:42' } }, GROUP_POLICY), true);
  assert.equal(isMemoryShareable({ ...observed, metadata: { sourceId: 'group:42' } }, GROUP_POLICY), true);
  assert.equal(isMemoryShareable({ ...observed, sourceKey: 'group:42', metadata: {} }, GROUP_POLICY), true);
  assert.equal(memorySourceKeys(observed).includes('group:42'), true);
});

test('M5 敏感来源一律不进私信提示词，即使来源被 opt-in', () => {
  const allowedAll = { version: 1, confirmedFacts: true, qqHistorySources: ['group:42', 'private:42'] };
  for (const metadata of [{ sourceType: 'private' }, { privacy: 'internal-reference' }, { sensitive: true }, { visibility: 'private' }, { visibility: 'private-contact' }]) {
    const item = { origin: 'qq-history', status: 'observed-history', content: '私聊里提过的事', metadata: { sourceKey: 'group:42', ...metadata } };
    assert.equal(isMemoryShareable(item, allowedAll), false, `敏感标签 ${JSON.stringify(metadata)} 必须拦截`);
  }
  assert.equal(isMemoryShareable({ origin: 'qq', status: 'confirmed', content: '私聊内容', metadata: { sourceType: 'private' } }, GROUP_POLICY), false);
});

test('M6 策略文件只接受合法字段，忽略脏值', () => {
  const stateDir = tmp();
  fs.writeFileSync(path.join(stateDir, MEMORY_SHARING_FILE), JSON.stringify({ version: 1, confirmedFacts: false, qqHistorySources: ['group:42', '  ', 7, null] }));
  assert.deepEqual(readMemorySharingPolicy({ stateDir }), { version: 1, confirmedFacts: false, qqHistorySources: ['group:42'] });
  fs.writeFileSync(path.join(stateDir, MEMORY_SHARING_FILE), JSON.stringify({ version: 2, confirmedFacts: true, qqHistorySources: [] }));
  assert.deepEqual(readMemorySharingPolicy({ stateDir }), { version: 1, confirmedFacts: false, qqHistorySources: [] });
});
