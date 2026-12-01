// 2026-12-01：机器人把自己刚分享出去的作品当成「只有封面、没看过」的事故回归。
// 现场（12-01 21:08，皖江哈士奇）：21:08:18 机器人分享作品 7706207811734080777
// （账本原话「圆胖小蓝鲸在深蓝竖条里冒泡…」），21:09:26 对方问「这是啥古怪的东西」，
// 21:09:42 机器人回「我这边只看到封面，具体没看清诶」。
import test from 'node:test';
import assert from 'node:assert/strict';
import { sharedCardGuard } from '../chat-agent.mjs';
import { ownShareNotes, shareReasons } from '../share-notes.mjs';

const VIDEO = '7706207811734080777';
const REASON = '圆胖小蓝鲸在深蓝竖条里冒泡，字幕说本鱼不会说话但会冒泡，软萌又自嘲';

const card = (sender, videoId = VIDEO, extra = {}) => ({ id: 'msg:' + sender + videoId, sender, text: '', media: { type: 'shared-work', videoId, ...extra } });
const confirmed = (videoId = VIDEO, extra = {}) => ({ videoId, recipientId: 'conv:a', messageId: 'msg:d48f', reason: REASON, status: 'confirmed', completedAt: '2026-12-01T13:08:23.277Z', ...extra });

test('S1 自己的分享不再被当成「只有封面」，并且带上当时的原话', () => {
  const messages = [card('outgoing'), { id: 'msg:text', sender: 'incoming', text: '这是啥古怪的东西' }];
  const notes = ownShareNotes({ ledger: { operations: [confirmed()] }, messages, recipientId: 'conv:a' });
  assert.equal(notes.length, 1);
  assert.equal(notes[0].reason, REASON);
  const guard = sharedCardGuard({ messages, mediaObservations: [], ownShareNotes: notes });
  assert.match(guard, /自己分享的作品/);
  assert.match(guard, new RegExp(VIDEO));
  assert.ok(guard.includes(REASON), '原话要进提示词');
  assert.doesNotMatch(guard, /只有封面和标题，没有画面采样/, '不能再说只有封面');
});

test('S2 对方分享、确实没有采样时：只许聊封面和标题，但不许说「没看清」', () => {
  const guard = sharedCardGuard({ messages: [card('incoming')], mediaObservations: [], ownShareNotes: [] });
  assert.match(guard, /画面证据边界/);
  assert.match(guard, new RegExp(VIDEO));
  assert.match(guard, /就着封面、标题、作者自然聊/, '要引导它聊手上有的东西');
  assert.match(guard, /不要说“没看到\/没看清\/只看到封面”这类话/, '不能再说「坦白没看清」');
  assert.doesNotMatch(guard, /坦白没看清/, '旧措辞会直接变成「我这边只看到封面」');
  assert.doesNotMatch(guard, /自己分享的作品/);
});

test('S3 对方分享但已经采样过：不再设限', () => {
  const guard = sharedCardGuard({ messages: [card('incoming')], mediaObservations: [{ sharedWork: { videoId: VIDEO } }], ownShareNotes: [] });
  assert.equal(guard, '');
});

test('S4 卡片自带摘要（分享时已总结）时不再设限', () => {
  const guard = sharedCardGuard({ messages: [card('incoming', VIDEO, { summary: '小蓝鲸冒泡' })], mediaObservations: [], ownShareNotes: [] });
  assert.equal(guard, '');
});

test('S5 本账号发出、但账本里查不到：仍按「没有画面证据」处理，措辞与对方分享区分开', () => {
  const guard = sharedCardGuard({ messages: [card('outgoing')], mediaObservations: [], ownShareNotes: [] });
  assert.match(guard, /本账号发出的分享/);
  assert.match(guard, /就着封面或标题自然聊/);
  assert.match(guard, /也不要说自己没看到、没看清/);
  assert.doesNotMatch(guard, /画面证据边界/);
});

test('S6 没真正发出去的分享不能当证据：not-sent / uncertain 不算', () => {
  for (const status of ['not-sent', 'uncertain', 'reserved', 'clicking']) {
    const notes = ownShareNotes({ ledger: { operations: [confirmed(VIDEO, { status })] }, messages: [card('outgoing')], recipientId: 'conv:a' });
    assert.deepEqual(notes, [], status);
  }
});

test('S7 只认这个收件人的那次分享：发给别人的原话不能套过来', () => {
  const notes = ownShareNotes({ ledger: { operations: [confirmed(VIDEO, { recipientId: 'conv:b' })] }, messages: [card('outgoing')], recipientId: 'conv:a' });
  assert.deepEqual(notes, []);
});

test('S8 同一作品分享过多次（含失败重试）：取最近一次成功的那句', () => {
  const ledger = { operations: [
    confirmed(VIDEO, { reason: '第一次的说法', completedAt: '2026-12-01T10:00:00.000Z' }),
    confirmed(VIDEO, { reason: '后来的说法', completedAt: '2026-12-01T13:08:23.277Z' }),
    confirmed(VIDEO, { reason: '失败的尝试', status: 'not-sent', completedAt: '2026-12-01T13:09:00.000Z' }),
  ] };
  assert.equal(shareReasons(ledger, { recipientId: 'conv:a' }).get(VIDEO).reason, '后来的说法');
});

test('S9 账本损坏或字段缺失：当作没有证据，绝不抛错', () => {
  const broken = [null, undefined, 'x', 42, [], {}, { operations: 'x' }, { operations: [null, 1, { videoId: {} }] }];
  for (const ledger of broken) assert.deepEqual(ownShareNotes({ ledger, messages: [card('outgoing')], recipientId: 'conv:a' }), []);
  assert.deepEqual(ownShareNotes(), []);
  assert.equal(sharedCardGuard(), '');
});

test('S10 原话超长按 200 字截断；没有原话时仍能认出是自己的分享', () => {
  const long = '鲸'.repeat(500);
  const notes = ownShareNotes({ ledger: { operations: [confirmed(VIDEO, { reason: long })] }, messages: [card('outgoing')], recipientId: 'conv:a' });
  assert.equal(notes[0].reason.length, 200);
  const noReason = ownShareNotes({ ledger: { operations: [confirmed(VIDEO, { reason: '   ' })] }, messages: [card('outgoing')], recipientId: 'conv:a' });
  assert.deepEqual(noReason, [], '只有空白原话不算有证据');
});

test('S11 上下文里没有那张卡片时不多嘴；同一作品只提一次', () => {
  assert.deepEqual(ownShareNotes({ ledger: { operations: [confirmed()] }, messages: [card('outgoing', '9999')], recipientId: 'conv:a' }), []);
  const notes = ownShareNotes({ ledger: { operations: [confirmed()] }, messages: [card('outgoing'), card('outgoing')], recipientId: 'conv:a' });
  assert.equal(notes.length, 1);
  const guard = sharedCardGuard({ messages: [card('outgoing'), card('outgoing')], mediaObservations: [], ownShareNotes: notes });
  assert.equal(guard.match(new RegExp(VIDEO, 'g')).length, 1);
});
