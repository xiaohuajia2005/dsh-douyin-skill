// 2026-12-22 回归：大肥鱼自主观看后原生转发出去的作品，DOM 读不到 videoId（只有作者/封面/safeOpenSelector），
// 好友追问「啥啊这个视频」时，旧逻辑三处断点：asksAboutMedia 不认口语短问句 / outgoingShareFor 要求 videoId /
// ownShareNotes + sharedCardGuard 只按 videoId 对账本。这里锁住这三处。
import test from 'node:test';
import assert from 'node:assert/strict';
import { ChatService, asksAboutMedia } from '../chat-service.mjs';
import { ownShareNotes } from '../share-notes.mjs';
import { sharedCardGuard } from '../chat-agent.mjs';

const svc = () => {
  const s = Object.create(ChatService.prototype);
  s.stateDir = '';
  s.persist = () => {};
  return s;
};
const card = (extra = {}) => ({
  id: 'msg:d0323b1c',
  sender: 'outgoing',
  text: '',
  sentAt: new Date().toISOString(),
  media: {
    type: 'shared-work', videoId: null, url: null, title: null, author: '乐鱼白饭记',
    isPhotoGallery: false, requiresVisual: true, understandingScope: 'card-cover-and-dom-metadata',
    canResolveByOpeningCard: true, imageCount: 1,
    safeOpenSelector: '[data-deepseek-message-id="msg:d0323b1c"] .MessageItemShareAwemecontainer',
    ...extra,
  },
});

test('R1 口语短追问能被识别为「在问这条作品」，非追问不误伤', () => {
  for (const t of ['啥啊这个视频', '这什么视频啊，我没看懂啊', '这什么视频啊', '这个视频里讲了啥', '这视频什么意思', '这作品讲什么', '没看懂']) {
    assert.equal(asksAboutMedia(t), true, `该命中：${t}`);
  }
  for (const t of ['视频啊', '你只能看到封面，看不到视频吗', '今天好累', '短视频怎么拍', '这个视频怎么剪']) {
    assert.equal(asksAboutMedia(t), false, `不该命中：${t}`);
  }
});

test('R2 出站卡片 videoId 为 null 但有 safeOpenSelector、且对方在问，outgoingShareFor 要接住', () => {
  const result = svc().outgoingShareFor({ context: [] }, [{ sender: 'incoming', text: '啥啊这个视频' }], [card()]);
  assert.deepEqual(result, { messageId: 'msg:d0323b1c', videoId: null });
});

test('R3 既没有 videoId 也没有 safeOpenSelector 的卡片不触发', () => {
  const bare = card({ safeOpenSelector: undefined });
  assert.equal(svc().outgoingShareFor({ context: [] }, [{ sender: 'incoming', text: '啥啊这个视频' }], [bare]), null);
});

test('R4 超过 30 分钟的旧出站卡片不触发深读', () => {
  const old = card(); old.sentAt = new Date(Date.now() - 31 * 60_000).toISOString();
  assert.equal(svc().outgoingShareFor({ context: [] }, [{ sender: 'incoming', text: '这什么视频啊' }], [old]), null);
});

const OP = {
  videoId: '7703186095219035402',
  recipientId: 'conv:a',
  reason: '这条讲养大肥鱼时被养的那边是什么感觉，说“记性不好，但记仇”，挺有意思，想给老大看看',
  status: 'resolved-confirmed',
  completedAt: '2026-12-22T10:23:28.984Z',
};
const OUT = { id: 'msg:d0323b1c', sender: 'outgoing', text: '', sentAt: '2026-12-22T10:23:40.025Z', media: card().media };
const IN = { id: 'msg:a5abdca7', sender: 'incoming', text: '啥啊这个视频', sentAt: '2026-12-22T10:30:40.024Z' };

test('R5 账本 op 没有 messageId 时，用 5 分钟内的发送时间认领自己的转发卡片', () => {
  const notes = ownShareNotes({ ledger: { operations: [OP] }, messages: [OUT, IN], recipientId: 'conv:a' });
  assert.equal(notes.length, 1);
  assert.equal(notes[0].videoId, OP.videoId);
  assert.equal(notes[0].messageId, 'msg:d0323b1c');
  assert.equal(notes[0].reason, OP.reason);
});

test('R6 卡片带作者/封面/原话进 sharedCardGuard 的「自己分享的作品」提示', () => {
  const notes = ownShareNotes({ ledger: { operations: [OP] }, messages: [OUT, IN], recipientId: 'conv:a' });
  const guard = sharedCardGuard({ messages: [OUT, IN], mediaObservations: [], ownShareNotes: notes });
  assert.match(guard, /自己分享的作品/);
  assert.ok(guard.includes(OP.reason), '账本原话要进提示词');
  assert.match(guard, /作者 乐鱼白饭记 的作品/);
  assert.doesNotMatch(guard, /画面证据边界/, '自己分享的卡片不该被当成只有封面的对方分享');
});

test('R7 时间对不上（相差超过 5 分钟）不认领，宁可不给证据也不编', () => {
  const late = { ...OUT, sentAt: '2026-12-22T10:45:00.000Z' };
  const notes = ownShareNotes({ ledger: { operations: [OP] }, messages: [late, IN], recipientId: 'conv:a' });
  assert.equal(notes.length, 0);
});

test('R8 显式带 videoId 的出站卡片优先占住账本，时间匹配不重复认领', () => {
  const explicit = { ...OUT, id: 'msg:explicit', media: { ...OUT.media, videoId: OP.videoId } };
  const notes = ownShareNotes({ ledger: { operations: [OP] }, messages: [explicit, OUT, IN], recipientId: 'conv:a' });
  assert.equal(notes.length, 1);
  assert.equal(notes[0].messageId, 'msg:explicit');
});

test('R9 账本 op 带 messageId 时，即使完成时间与卡片相差较远也能按 messageId 对上', () => {
  const distant = { ...OUT, sentAt: '2026-12-22T11:05:00.000Z' };
  const withId = { ...OP, messageId: 'msg:d0323b1c' };
  const notes = ownShareNotes({ ledger: { operations: [withId] }, messages: [distant, IN], recipientId: 'conv:a' });
  assert.equal(notes.length, 1);
  assert.equal(notes[0].messageId, 'msg:d0323b1c');
});
