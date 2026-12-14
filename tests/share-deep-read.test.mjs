// ============================================================
// 按需深读：追问画面才花配额（2026-12-12）
//
// 背景：一晚上 11 个分享视频全做了深读（播放 9 秒 + 3 帧送模型），5 次配额在 21:02 用光，
// 之后对方追问「这个腿怎么样」「这丝袜是不是很修腿型」反而只能看封面。
// 现在默认只读卡片封面与元数据，对方在 10 分钟内追问画面时才回头读一次完整画面。
//
// 这组测试锁三件事：
//   A1 「问画面」的判定要接住现场的真实措辞，又不能把「你说过这种你很喜欢」当成追问；
//   A2 追问窗口只在 10 分钟内有效，过期就当话题过去了，不再花配额；
//   A3 只有卡片级观察才算待深读；已经读过画面或被追问深读过的要清掉，避免下一次重复消耗。
// ============================================================
import test from 'node:test';
import assert from 'node:assert/strict';
import { ChatService, asksAboutMedia } from '../chat-service.mjs';

test('A1 追问画面的真实措辞要命中', () => {
  for (const text of ['这个腿怎么样', '这丝袜是不是很修腿型', '这条好看吗', '看了吗', '你看了这个视频吗？', '看完了吗', '有什么感想', '观后感', '画面怎么样', '这个有印象吗', '刚发的那个舞是什么']) {
    assert.equal(asksAboutMedia(text), true, `该命中却没命中：${text}`);
  }
});

test('A2 正常聊天和抱怨不能被当成追问，否则每个分享都会被深读', () => {
  for (const text of ['你说过这种你很喜欢，很上头', '怎么不回我信息', '今天好累', '视频啊', '我 21:04 才下班', '你只能看到封面，看不到视频吗', '', '   ']) {
    assert.equal(asksAboutMedia(text), false, `不该命中却命中了：${text}`);
  }
  assert.equal(asksAboutMedia(null), false);
  assert.equal(asksAboutMedia('腿'.repeat(600)), false, '超长文本不判，避免正则扫大段内容');
});

const service = () => {
  const svc = Object.create(ChatService.prototype);
  svc.stateDir = '';
  svc.persist = () => {};
  return svc;
};
const incoming = (text, extra = {}) => ({ sender: 'incoming', text, ...extra });

test('A3 10 分钟内的追问才回头深读', () => {
  const svc = service();
  const mark = { pendingShare: { messageId: 'm1', videoId: '7684896061131405172', at: new Date().toISOString() } };
  const hit = svc.pendingShareFor(mark, [incoming('这个腿怎么样')]);
  assert.equal(hit.messageId, 'm1');
  assert.equal(hit.videoId, '7684896061131405172');
});

test('A4 超过窗口不再深读，配额留给当下', () => {
  const svc = service();
  const mark = { pendingShare: { messageId: 'm1', videoId: 'v', at: new Date(Date.now() - 7 * 60 * 60_000).toISOString() } };
  assert.equal(svc.pendingShareFor(mark, [incoming('这个腿怎么样')]), null);
});

test('A5 没有待深读的分享，或对方没问画面，都不深读', () => {
  const svc = service();
  assert.equal(svc.pendingShareFor({}, [incoming('这个腿怎么样')]), null);
  const mark = { pendingShare: { messageId: 'm1', videoId: 'v', at: new Date().toISOString() } };
  assert.equal(svc.pendingShareFor(mark, [incoming('今天好累')]), null);
  // 自己发的消息不算追问。
  assert.equal(svc.pendingShareFor(mark, [{ sender: 'outgoing', text: '这个腿怎么样' }]), null);
  // 同一批里对方发的媒体消息本身也不算追问。
  assert.equal(svc.pendingShareFor(mark, [incoming('', { media: { type: 'shared-work' } })]), null);
});

test('A6 只有卡片级观察才算待深读；读过画面的要清掉', () => {
  const svc = service();
  const card = [{ messageId: 'm1', sharedWork: { videoId: 'v' }, frames: [{}], understandingScope: 'card-metadata-only' }];
  const pending = svc.pendingShareFrom(card);
  assert.equal(pending.messageId, 'm1');
  assert.equal(pending.videoId, 'v');

  const deep = [{ messageId: 'm1', sharedWork: { videoId: 'v' }, frames: [{}], summary: '画面摘要', understandingScope: 'card-cover-and-timed-video-sampling' }];
  assert.equal(svc.pendingShareFrom(deep), null, '已经读过画面的不该再记成待深读');

  assert.equal(svc.pendingShareFrom([{ messageId: 'm1', frames: [{}] }]), null, '没有 videoId 不是分享作品');
  assert.equal(svc.pendingShareFrom([]), null);
  assert.equal(svc.pendingShareFrom(undefined), null);
});

// ------------------------------------------------------------
// A7/A8：12-14 阿瓦达啃大瓜现场回放
//
// 对方 21:19 分享一条机器人泡面的作品（只读了封面），21:53 才问
// 「你看了这个视频吗，有什么感想吗？」并同时发了一个表情。当时三处同时挡住：
//   ① 这句措辞原正则一个分支都不命中（只认紧挨着的「看了吗」）；
//   ② 10 分钟窗口早过（34 分钟）；
//   ③ 同批带表情，让「这轮没有新附件」这个前提不成立，深读检查直接跳过。
// 结果只能回「说实话只看了封面」——对方明说要感想，我们却自曝没看。
// ------------------------------------------------------------

test('A7 现场措辞与时长：34 分钟后问「你看了这个视频吗，有什么感想吗」仍要深读', () => {
  const svc = service();
  const mark = { pendingShare: { messageId: 'm1', videoId: '7718369300658097418', at: new Date(Date.now() - 34 * 60_000).toISOString() } };
  const hit = svc.pendingShareFor(mark, [incoming('你看了这个视频吗，有什么感想吗？'), incoming('', { media: { type: 'emoji' } })]);
  assert.ok(hit, '对方明说要感想，必须回头读那条视频');
  assert.equal(hit.videoId, '7718369300658097418');
});

test('A8 同批带表情不影响追问判定；真正的新分享才该先看新的', () => {
  const svc = service();
  const mark = { pendingShare: { messageId: 'm1', videoId: 'v', at: new Date().toISOString() } };
  assert.ok(svc.pendingShareFor(mark, [incoming('看了吗'), incoming('', { media: { type: 'emoji' } })]), '同批的表情不能把追问挡掉');
  assert.ok(svc.pendingShareFor(mark, [incoming('有什么感想'), incoming('', { media: { type: 'image' } })]), '图片同样不挡');
});
