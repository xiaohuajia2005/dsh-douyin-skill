// 2026-12-01：私信事件只有 { id, text }，排查「它说自己只看到封面」时只能回翻水位里的 context
// 才知道那张卡片是谁发的、是视频还是表情。这里锁住事件行必须带发送方与媒体类型。
import test from 'node:test';
import assert from 'node:assert/strict';
import { receivedEventSummary } from '../chat-events.mjs';

const video = (sender, extra = {}) => ({
  id: 'msg:d48f', sender, text: '',
  media: { type: 'shared-work', videoId: '7706207811734080777', title: '玄黄的小鲸鱼', author: '玄黄的小鲸鱼', ...extra },
});

test('E1 分享卡片：带上发送方、媒体类型和作品编号', () => {
  const row = receivedEventSummary(video('outgoing'));
  assert.equal(row.sender, 'outgoing', '发送方是这次事故的关键——自己发的才会误判');
  assert.equal(row.media.type, 'shared-work');
  assert.equal(row.media.videoId, '7706207811734080777');
  assert.equal(row.media.title, '玄黄的小鲸鱼');
});

test('E2 纯文字消息：媒体为 null，不塞空对象', () => {
  const row = receivedEventSummary({ id: 'msg:1', sender: 'incoming', text: '这是啥古怪的东西' });
  assert.deepEqual(row, { id: 'msg:1', sender: 'incoming', text: '这是啥古怪的东西', media: null });
});

test('E3 表情/图片/语音：记类型与标签，不记体积大的字段', () => {
  assert.deepEqual(receivedEventSummary({ id: 'a', sender: 'incoming', text: '', media: { type: 'emoji', label: '偷笑' } }).media, { type: 'emoji', label: '偷笑' });
  assert.deepEqual(receivedEventSummary({ id: 'b', sender: 'incoming', text: '', media: { type: 'voice', duration: 3, url: 'https://x/y.amr' } }).media, { type: 'voice' });
  assert.deepEqual(receivedEventSummary({ id: 'c', sender: 'incoming', text: '', media: { type: 'image', frames: [1, 2, 3] } }).media, { type: 'image' });
});

test('E4 缺字段或脏数据不抛错，也不写出假值', () => {
  for (const value of [null, undefined, 'x', 42, [], { media: 'x' }, { media: {} }, { id: 7 }]) {
    assert.doesNotThrow(() => receivedEventSummary(value));
  }
  assert.deepEqual(receivedEventSummary(null), { id: '', sender: null, text: '', media: null });
  assert.equal(receivedEventSummary({ id: 'x', media: { type: 'image' } }).media.type, 'image');
});

test('E5 控制字符与超长字段截断，避免一行日志被撑爆', () => {
  const row = receivedEventSummary({ id: 'x', sender: 'incoming', text: 'a', media: { type: 'shared-work', videoId: '1'.repeat(200), title: '鲸'.repeat(300) } });
  assert.equal(row.media.videoId.length, 80);
  assert.equal(row.media.title.length, 120);
  const dirty = receivedEventSummary({ id: 'x', sender: 'incoming', text: 'a', media: { type: 'image', label: '惊\n喜\u0000了' } });
  assert.equal(dirty.media.label, '惊 喜 了');
});

test('E6 兼容原字段：id 与 text 原样保留（老日志按这两个字段查）', () => {
  const row = receivedEventSummary(video('incoming'));
  assert.equal(row.id, 'msg:d48f');
  assert.equal(row.text, '');
});
