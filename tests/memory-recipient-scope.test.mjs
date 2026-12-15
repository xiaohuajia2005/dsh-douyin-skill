// tests/memory-recipient-scope.test.mjs —— 回复时按 recipient 载入记忆 + 跨收件人隔离
// 覆盖：
//   1) MemoryStar 好友记忆按 contactId 载入、不把另一个好友的事带进来；
//   2) 任一来源（日报、兴趣、影子/wiki）失败都不拖死整个记忆载入；
//   3) 共享记忆里带收件人标记的条目只给对应好友；
//   4) QQ 原始群历史默认不进抖音私信；私聊/内部参考一律不进；
//   5) 当前好友的画像/会话记忆更新走受限通道，非法 recipient 不落盘。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sharedReplyContext } from '../chat-agent.mjs';
import { isMemoryVisibleToRecipient, memoryRecipientOf, isMemoryShareable } from '../memory-sharing.mjs';
import { ChatService } from '../chat-service.mjs';

const A = `conv:${'a'.repeat(64)}`;
const B = `conv:${'b'.repeat(64)}`;
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'memory-scope-'));
const incoming = [{ sender: 'incoming', text: '今天怎么样' }];
const fakeAgent = (entries, policy = { version: 1, confirmedFacts: true, qqHistorySources: [] }) => ({
  config: { apiKey: 'test-key' },
  memorySharePolicy: policy,
  memoryStore: { recallForChat: () => ({ entries }) },
});

// ---------- 共享记忆跨收件人过滤 ----------

test('M1 带收件人标记的条目只给对应好友，未绑定的自己的观看记录照常可用', () => {
  const entries = [
    { origin: 'video', id: 1, status: 'observed-video', content: '自己刷到的视频笔记', metadata: {} },
    { origin: 'qq', id: 2, status: 'confirmed', content: '和 A 有关的确认事实', metadata: { sourceType: 'group', recipientId: A } },
    { origin: 'qq', id: 3, status: 'confirmed', content: '和 B 有关的确认事实', metadata: { sourceType: 'group', contactId: B } },
  ];
  const agentA = fakeAgent(entries);
  const textForA = sharedReplyContext(agentA, incoming, {}, A);
  assert.match(textForA, /自己刷到的视频笔记/);
  assert.match(textForA, /和 A 有关的确认事实/);
  assert.doesNotMatch(textForA, /和 B 有关的确认事实/);
  assert.equal(agentA.lastMemoryContext.recalledCount, 2);
  assert.equal(agentA.lastMemoryContext.crossRecipientSkipped, 1);
  assert.equal(agentA.lastMemoryContext.recipientScoped, true);

  const agentB = fakeAgent(entries);
  const textForB = sharedReplyContext(agentB, incoming, {}, B);
  assert.match(textForB, /和 B 有关的确认事实/);
  assert.doesNotMatch(textForB, /和 A 有关的确认事实/);
  assert.equal(agentB.lastMemoryContext.crossRecipientSkipped, 1);

  // 没有当前 recipient 时，绑定收件人的条目一律不注入，公共资料仍可用。
  const agentNone = fakeAgent(entries);
  const textNone = sharedReplyContext(agentNone, incoming, {}, '');
  assert.match(textNone, /自己刷到的视频笔记/);
  assert.doesNotMatch(textNone, /确认事实/);
  assert.equal(agentNone.lastMemoryContext.crossRecipientSkipped, 2);
});

test('M2 收件人字段识别包含多个常见键名，QQ 原始群历史默认不进私信', () => {
  assert.equal(memoryRecipientOf({ metadata: { recipientId: A } }), A);
  assert.equal(memoryRecipientOf({ metadata: { contactId: B } }), B);
  assert.equal(memoryRecipientOf({ metadata: { targetRecipientId: A } }), A);
  assert.equal(memoryRecipientOf({ metadata: {} }), '');
  assert.equal(isMemoryVisibleToRecipient({ metadata: { recipientIds: [] } }, A), true);

  const policy = { version: 1, confirmedFacts: true, qqHistorySources: [] };
  const entries = [
    { origin: 'qq', id: 10, status: 'confirmed', content: '确认事实', metadata: { sourceType: 'group' } },
    { origin: 'qq-history', id: 11, status: 'observed-history', content: '原始群聊历史', metadata: { sourceType: 'group', conversationKey: 'group:123' } },
    { origin: 'qq', id: 12, status: 'confirmed', content: '私聊确认事实', metadata: { sourceType: 'private', privacy: 'internal-reference' } },
  ];
  const agent = fakeAgent(entries, policy);
  const text = sharedReplyContext(agent, incoming, {}, A);
  assert.match(text, /确认事实/);
  assert.doesNotMatch(text, /原始群聊历史/);
  assert.doesNotMatch(text, /私聊确认事实/);
  assert.equal(agent.lastMemoryContext.recalledCount, 1);

  // 显式按来源 opt-in 且收件人匹配后，才允许这条原始历史。
  const opted = { version: 1, confirmedFacts: true, qqHistorySources: ['group:123'] };
  assert.equal(isMemoryShareable(entries[1], opted), true);
  const scoped = [{ ...entries[1], metadata: { ...entries[1].metadata, recipientId: A } }];
  const agentOpted = fakeAgent(scoped, opted);
  assert.match(sharedReplyContext(agentOpted, incoming, {}, A), /原始群聊历史/);
  const agentWrong = fakeAgent(scoped, opted);
  assert.doesNotMatch(sharedReplyContext(agentWrong, incoming, {}, B), /原始群聊历史/);
});

test('M3 共享记忆读取失败时仍不影响其它上下文，不抛错', () => {
  const agent = { config: { apiKey: 'test-key' }, memorySharePolicy: { version: 1, confirmedFacts: true, qqHistorySources: [] }, memoryStore: { recallForChat: () => { throw new Error('store down'); } } };
  const text = sharedReplyContext(agent, incoming, { interests: [{ topic: '鲸鱼', signal: 'like', evidenceCount: 2, evidence: [{ basisCode: 'sustained-watch' }] }] }, A);
  assert.match(text, /鲸鱼/);
  assert.equal(agent.lastMemoryContext.available, false);
  assert.equal(agent.lastMemoryContext.interestCount, 1);
});

// ---------- ChatService 自己的好友记忆（MemoryStar）按 recipient 载入 ----------

function makeService(agentOverrides = {}) {
  const stateDir = tmp();
  const browser = { listContacts: async () => [], readConversation: async () => ({}), sendMessage: async () => ({}) };
  const agent = {
    config: { apiKey: 'test-key' },
    personaMemory: { snapshot: () => ({ interests: [{ topic: '鲸鱼', signal: 'like' }, { topic: '猫', signal: 'dislike' }] }) },
    extractMemories: async () => ({ facts: [{ text: '对方喜欢喝奶茶', kind: 'preference', importance: 4 }], self: [] }),
    ...agentOverrides,
  };
  return { service: new ChatService({ browser, agent, stateDir }), stateDir };
}

test('M4 好友画像/会话记忆按 recipient 载入，不串到另一个好友', () => {
  const { service } = makeService();
  service.memory.contact(A, '好友甲');
  service.memory.addFacts(A, '好友甲', [{ text: '好友甲最近在准备考试', kind: 'event', importance: 4 }]);
  service.memory.contact(B, '好友乙');
  service.memory.addFacts(B, '好友乙', [{ text: '好友乙养了一只橘猫', kind: 'fact', importance: 4 }]);

  const forA = service.memoryContextFor(A, incoming);
  const forB = service.memoryContextFor(B, incoming);
  assert.match(forA, /只属于和「好友甲」的往来/);
  assert.match(forA, /好友甲最近在准备考试/);
  assert.doesNotMatch(forA, /橘猫/);
  assert.match(forB, /只属于和「好友乙」的往来/);
  assert.match(forB, /橘猫/);
  assert.doesNotMatch(forB, /准备考试/);
  // 自己的全局兴趣（大肥鱼）按 like 载入，不是某个好友的隐私。
  assert.match(forA, /最近常看\/喜欢：鲸鱼/);
  assert.doesNotMatch(forA, /猫、/);
});

test('M5 日报/兴趣/wiki 影子关闭或失败不会卡死好友记忆载入', () => {
  const { service } = makeService();
  service.memory.contact(A, '好友甲');
  service.memory.addFacts(A, '好友甲', [{ text: '好友甲喜欢打羽毛球', kind: 'preference', importance: 4 }]);
  service.digestContextFor = () => { throw new Error('wiki digest off'); };
  const text = service.memoryContextFor(A, incoming);
  assert.match(text, /好友甲喜欢打羽毛球/);
  assert.match(text, /只属于和「好友甲」的往来/);

  const throwSnapshot = makeService({ personaMemory: { snapshot: () => { throw new Error('persona unavailable'); } } });
  throwSnapshot.service.memory.contact(A, '好友甲');
  throwSnapshot.service.memory.addFacts(A, '好友甲', [{ text: '好友甲周末去爬山', kind: 'event', importance: 3 }]);
  throwSnapshot.service.digestContextFor = () => '';
  const text2 = throwSnapshot.service.memoryContextFor(A, incoming);
  assert.match(text2, /好友甲周末去爬山/);
});

test('M6 当前好友的画像/会话记忆更新走受限通道，非法/跨收件人不写', async () => {
  const { service } = makeService();
  const before = JSON.stringify(service.memory.state.contacts);
  // 非法 recipient：不会创建联系人记录，也不会调用模型抽取。
  let called = 0;
  service.agent.extractMemories = async () => { called += 1; return { facts: [{ text: '对方喜欢喝奶茶', kind: 'preference', importance: 4 }], self: [] }; };
  await service.captureMemory({ id: 'not-a-recipient', name: '坏人' }, incoming, new AbortController().signal);
  assert.equal(called, 0);
  assert.equal(JSON.stringify(service.memory.state.contacts), before);

  // 合法当前好友：通过 friend-profile/session-memory 受限通道，无需 memory-write 人工令牌文件。
  const stateDir = path.dirname(service.memory.file);
  assert.equal(fs.existsSync(path.join(stateDir, 'human-approvals.json')), false);
  await service.captureMemory({ id: A, name: '好友甲' }, incoming, new AbortController().signal);
  // extractEvery 默认 6，先累计 pending；连续 6 次应触发一次写入。
  for (let i = 0; i < 5; i += 1) await service.captureMemory({ id: A, name: '好友甲' }, incoming, new AbortController().signal);
  assert.equal(called, 1);
  assert.match(JSON.stringify(service.memory.state.contacts[A]), /对方喜欢喝奶茶/);
  assert.equal(Object.keys(service.memory.state.contacts).includes(B), false);
});
