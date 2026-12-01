// 2026-12-01：补答——上一条自己回的「只看到封面」之后要能回来补一句。
// 现场（12-01 21:09，皖江哈士奇）：21:08:18 机器人自己分享作品 7706207811734080777，
// 21:09:26 对方问「这是啥古怪的东西」，21:09:36 回了「我这边只看到封面，具体没看清诶，你讲下关键那部分」，
// 之后再没有下文——现有补答只认「对方发来、已读未回」的尾消息，接不住「我把天聊死了」这种情况。
import test from 'node:test';
import assert from 'node:assert/strict';
import { followUpCandidate, followUpGuard, DUD_REPLY_PATTERN } from '../chat/followup.mjs';
import { ChatAgent } from '../chat-agent.mjs';
import { sendingPending } from '../chat-service.mjs';

const VIDEO = '7706207811734080777';
const NOW = Date.parse('2026-12-01T13:20:00.000Z');
const DUD = '我这边只看到封面，具体没看清诶，你讲下关键那部分';

const card = (sender = 'outgoing', sentAt = '2026-12-01T13:08:18.069Z') => ({ id: 'msg:card', sender, text: '', sentAt, media: { type: 'shared-work', videoId: VIDEO } });
const dud = (sentAt = '2026-12-01T13:09:36.884Z', text = DUD) => ({ id: 'msg:dud', sender: 'outgoing', text, sentAt });
const question = () => ({ id: 'msg:q', sender: 'incoming', text: '这是啥古怪的东西', sentAt: '2026-12-01T13:09:26.669Z' });

const live = () => [card(), question(), dud()];

test('F1 尾消息是自己的敷衍回复：命中，并带回卡片、对方的问题和原话', () => {
  const hit = followUpCandidate({ messages: live(), now: NOW });
  assert.ok(hit, '应该判定为可补答');
  assert.equal(hit.videoId, VIDEO);
  assert.equal(hit.reply.id, 'msg:dud');
  assert.equal(hit.question.text, '这是啥古怪的东西');
  assert.equal(hit.dudText, DUD);
  assert.ok(hit.age > 0);
});

test('F2 尾消息是对方发的：不归补答管（那是正常回复）', () => {
  assert.equal(followUpCandidate({ messages: [card(), dud(), question()], now: NOW }), null);
});

test('F3 已经补过：同一条不再补第二次', () => {
  const mark = { followUp: { messageId: 'msg:dud', attempts: 1, handled: true } };
  assert.equal(followUpCandidate({ messages: live(), mark, now: NOW }), null);
});

test('F4 只在 60 分钟内补：超时不翻旧账，差一分钟仍然补', () => {
  const late = Date.parse('2026-12-01T14:09:37.000Z');
  const early = Date.parse('2026-12-01T14:09:36.000Z');
  assert.equal(followUpCandidate({ messages: live(), now: late }), null, '61 分钟后不再补');
  assert.ok(followUpCandidate({ messages: live(), now: early }), '59 分钟内仍然补');
});

test('F5 上下文里找不到分享卡片：无从补起，不补', () => {
  const messages = [question(), dud()];
  assert.equal(followUpCandidate({ messages, now: NOW }), null);
});

test('F6 敷衍回复不在末尾（后面还有别的）：不补', () => {
  const messages = [card(), question(), dud(), { id: 'msg:later', sender: 'outgoing', text: '刚去洗了个手', sentAt: '2026-12-01T13:12:00.000Z' }];
  assert.equal(followUpCandidate({ messages, now: NOW }), null);
});

test('F7 普通聊天里的「看不清」不算：只有尾消息命中话术才触发', () => {
  const messages = [card(), { id: 'msg:x', sender: 'incoming', text: '这电脑屏幕看不清了', sentAt: '2026-12-01T13:10:00.000Z' }, { id: 'msg:y', sender: 'outgoing', text: '调下分辨率', sentAt: '2026-12-01T13:10:30.000Z' }];
  assert.equal(followUpCandidate({ messages, now: NOW }), null);
  assert.equal(DUD_REPLY_PATTERN.test('我这边只看到封面'), true);
  assert.equal(DUD_REPLY_PATTERN.test('调下分辨率'), false);
});

test('F8 脏数据不抛错，一律当作不补', () => {
  for (const messages of [null, undefined, 'x', [], [{}], [null], [{ id: 'a' }]]) {
    assert.doesNotThrow(() => followUpCandidate({ messages, now: NOW }));
    assert.equal(followUpCandidate({ messages, now: NOW }), null);
  }
  assert.equal(followUpCandidate(), null);
  assert.equal(followUpCandidate({ messages: live(), now: NaN }), null);
});

test('F9 补答提示词：引用原话，禁止道歉与「没看清」，限定 1 到 2 句', () => {
  const guard = followUpGuard({ dudText: DUD, question: '这是啥古怪的东西' });
  assert.match(guard, /【补答】/);
  assert.ok(guard.includes('只看到封面'), '要让它看见自己上一条说了什么');
  assert.ok(guard.includes('这是啥古怪的东西'), '要带上对方当时的问题');
  assert.match(guard, /不要道歉/);
  assert.match(guard, /不要提「刚才没看清 \/ 之前没看到 \/ 只看到封面」/);
  assert.match(guard, /1 到 2 句/);
  assert.doesNotMatch(followUpGuard({}), /undefined|null/);
});

test('F10 真的进到模型提示词里：带 followUp 时出现【补答】，不带时不出现', async () => {
  let system = '';
  const agent = new ChatAgent({
    config: { apiKey: '', baseUrl: 'x', model: 'm', timeoutMs: 5000 },
    replyProvider: async ({ system: value }) => { system = value; return { text: '对了那条我看着了，圆胖小蓝鲸在竖条里冒泡', usage: {} }; },
  });
  const out = await agent.reply({ messages: live(), ownShareNotes: [{ videoId: VIDEO, reason: '圆胖小蓝鲸在深蓝竖条里冒泡' }], purpose: 'follow-up', followUp: { dudText: DUD, question: '这是啥古怪的东西' } });
  assert.match(system, /【补答】/);
  assert.ok(system.includes('圆胖小蓝鲸在深蓝竖条里冒泡'), '自己分享的原话要一起带上');
  assert.ok(out.text.length > 0);
  let plain = '';
  const agent2 = new ChatAgent({
    config: { apiKey: '', baseUrl: 'x', model: 'm', timeoutMs: 5000 },
    replyProvider: async ({ system: value }) => { plain = value; return { text: '好', usage: {} }; },
  });
  await agent2.reply({ messages: [card(), question()], ownShareNotes: [] });
  assert.doesNotMatch(plain, /【补答】/, '普通回复不能带补答指令');
});

// 12-01 22:44 现场：补答真的走到发送了，但补答路径事先没有 mark.pending，
// 发送前那次快照赋值里读 pending.recoveryEvidence 直接抛 TypeError，一个字都没发出去，
// 会话却被记成「发送不明、需人工核对」。以下三条锁住这条路径。
test('F11 重试次数可热调：失败一次后只有 maxAttempts=2 才允许再补', () => {
  const mark = { followUp: { messageId: 'msg:dud', attempts: 1, handled: false } };
  assert.equal(followUpCandidate({ messages: live(), mark, now: NOW, maxAttempts: 1 }), null, '默认只补一次');
  assert.ok(followUpCandidate({ messages: live(), mark, now: NOW, maxAttempts: 2 }), '放宽到两次后应允许重试');
});

test('F12 补答没先建 pending 时，发送快照不抛错，记成一条新的发送记录', () => {
  let snap;
  assert.doesNotThrow(() => { snap = sendingPending(undefined, '对了那条我看了，圆胖小蓝鲸在冒泡'); });
  assert.equal(snap.phase, 'sending');
  assert.equal(snap.text, '对了那条我看了，圆胖小蓝鲸在冒泡');
  assert.equal(snap.recoveryEvidence, null, '没有旧账就不该凭空造证据');
  assert.ok(Number.isFinite(Date.parse(snap.at)), '要带可解析的时间戳');
});

test('F13 有旧待答记录时保留原字段，并把 beforeDispatch 置为 false', () => {
  const pending = { phase: 'model', incoming: [{ id: 'msg:q' }], recoveryEvidence: { beforeDispatch: true, contact: { id: 'conv:x' } } };
  const snap = sendingPending(pending, '好');
  assert.equal(snap.phase, 'sending');
  assert.deepEqual(snap.incoming, [{ id: 'msg:q' }]);
  assert.equal(snap.recoveryEvidence.beforeDispatch, false);
  assert.equal(snap.recoveryEvidence.contact.id, 'conv:x');
  assert.notEqual(pending.recoveryEvidence, snap.recoveryEvidence, '不能改到原对象');
  assert.equal(pending.recoveryEvidence.beforeDispatch, true);
});
