// 2026-12-25 看门狗告警修复回归：
//  ① 评论分享卡片指纹：同一视频下三张评论分享卡只有评论原话/评论者不同，指纹必须能区分，否则身份核对把它判成 ambiguous-new 并暂停联系人。
//  ② 相对展示时间（16:42 / 昨天 16:42 / 3小时前 / 刚刚）折算绝对时间，使问候链路能判断静置时长。
import test from 'node:test';
import assert from 'node:assert/strict';
import { messageFingerprint } from '../chat-message.mjs';
import { resolveDisplayedTime } from '../chat-service.mjs';
import { greetEligibility } from '../service/proactive-context.mjs';

const commentCard = (over = {}) => ({
  id: 'dom-1', sender: 'incoming', direction: 'incoming', kind: 'shared-work', text: '',
  timestamp: '2026-12-25T18:15:30+08:00', latestEndVerified: true,
  media: {
    type: 'shared-work', shareKind: 'comment', videoId: null, url: null, isPhotoGallery: false,
    commentAuthor: '额额', commentText: '一群猪。连我家牲畜都知道。吃饭都不会弄得满都是。',
    title: null, author: null,
    ...over,
  },
});

test('W1 评论分享卡：评论原话或评论者不同 → 指纹不同（同一视频也不再撞指纹）', () => {
  const a = messageFingerprint(commentCard());
  const b = messageFingerprint(commentCard({ commentText: '回复 @额额：我要是大权在握，我也让一群人跪着听我讲感人的废话' }));
  const c = messageFingerprint(commentCard({ commentAuthor: '另一个评论者' }));
  assert.notEqual(a, b);
  assert.notEqual(a, c);
});

test('W2 评论分享卡：异步加载的标题/作者变化 → 指纹保持稳定', () => {
  const a = messageFingerprint(commentCard());
  const b = messageFingerprint(commentCard({ title: '一群猪。连我家牲畜都知道。吃饭都不会弄得满都是。', author: '某视频作者' }));
  assert.equal(a, b);
});

test('W3 普通分享卡（非评论）行为不变：videoId 相同仍同指纹、videoId 不同指纹不同', () => {
  const plain = (videoId = 'video-001') => ({ ...commentCard(), media: { type: 'shared-work', videoId, url: `https://www.douyin.com/video/${videoId}`, isPhotoGallery: false } });
  assert.equal(messageFingerprint(plain()), messageFingerprint(plain()));
  assert.notEqual(messageFingerprint(plain()), messageFingerprint(plain('video-002')));
});

test('W4 resolveDisplayedTime：相对展示时间按上海时区折算为绝对时间', () => {
  const now = Date.parse('2026-12-25T19:48:00+08:00');
  assert.equal(resolveDisplayedTime('16:42', now).iso, '2026-12-25T08:42:00.000Z');
  assert.equal(resolveDisplayedTime('23:50', now).iso, '2026-12-24T15:50:00.000Z', '没写昨天但钟点在未来 → 昨天的');
  assert.equal(resolveDisplayedTime('昨天 16:42', now).iso, '2026-12-24T08:42:00.000Z');
  assert.equal(resolveDisplayedTime('前天 09:05', now).iso, '2026-12-23T01:05:00.000Z');
  assert.equal(resolveDisplayedTime('3小时前', now).iso, '2026-12-25T08:48:00.000Z');
  assert.equal(resolveDisplayedTime('5分钟前', now).iso, '2026-12-25T11:43:00.000Z');
  assert.equal(resolveDisplayedTime('刚刚', now).iso, '2026-12-25T11:48:00.000Z');
  assert.equal(resolveDisplayedTime('2026-12-25T08:42:00.000Z', now).iso, '2026-12-25T08:42:00.000Z', '已经是 ISO 的原样保留');
  assert.equal(resolveDisplayedTime('不是时间', now), null);
  assert.equal(resolveDisplayedTime('25:99', now), null);
});

test('W5 解析后的 16:42 能被问候资格判定接受（静置 3.06h ≥ 2h）', () => {
  const now = Date.parse('2026-12-25T19:48:00+08:00');
  const at = resolveDisplayedTime('16:42', now).iso;
  const result = greetEligibility({ sender: 'outgoing', at, now, minIdleHours: 2, catchUpMaxAgeHours: 12 });
  assert.equal(result.ok, true);
});
