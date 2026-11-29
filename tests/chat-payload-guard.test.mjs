// 2026-11-29：模型把内部消息结构当正文复述出去的真实事故回归。
// 现场（11-29 16:42，皖江哈士奇）：对方发了一个表情，提示词里这条消息是以
// {"messageId":"msg:d3954c49…","text":"","media":{"type":"emoji"}} 形式摆给模型的，
// 模型把它当成"对方说的话"，回复里原样抄了一段，对方收到的最后一条就是
// 「这下真是deepsleep了，睡成一团 {"messageId":"msg:d3954c49…",…}」。
import test from 'node:test';
import assert from 'node:assert/strict';
import { stripInternalPayload, parseChatOutput } from '../chat-output.mjs';
import { normalizeChatReplyText } from '../chat-agent.mjs';

const LEAKED = '这下真是deepsleep了，睡成一团 {"messageId":"msg:d3954c49f9b37a4e2c8ff5158117b4c0","text":"","media":{"type":"emoji"}}';

test('内部消息结构被复述时，从出现处截断，前半句保留', () => {
  assert.equal(stripInternalPayload(LEAKED), '这下真是deepsleep了，睡成一团');
  assert.equal(normalizeChatReplyText(LEAKED), '这下真是deepsleep了，睡成一团');
  assert.deepEqual(parseChatOutput(LEAKED).text, '这下真是deepsleep了，睡成一团');
});

test('同一串的几种写法都要挡住：空格、字段顺序、只漏一个字段', () => {
  const variants = [
    '好呀 { "messageId" : "msg:abc" }',
    '好呀 {"text":"","media":{"type":"image"}}',
    '好呀 {"understandingScope":"single-message-image"}',
    '好呀 {"videoSampling":{"frameCount":3}}',
    '好呀 "messageId":"msg:abc","text":""',
  ];
  for (const raw of variants) assert.equal(stripInternalPayload(raw), '好呀', raw);
});

test('正常聊天里的花括号、数字、冒号不受影响', () => {
  const normal = ['今天 20:30 有空吗', '他发了个 {"a":1} 的配置给我看', '「鲸鱼」那个表情我也存了', '3:2 那场赢了'];
  for (const text of normal) assert.equal(stripInternalPayload(text), text);
});

test('整条都是内部结构时按空回复处理，不会把空串发出去', () => {
  const only = '{"messageId":"msg:abc","text":"","media":{"type":"emoji"}}';
  assert.equal(stripInternalPayload(only), '');
  assert.throws(() => normalizeChatReplyText(only), /私信回复为空/);
  assert.equal(parseChatOutput(only).text, '');
});

test('截断不影响同一句里的表情与贴纸标记', () => {
  const parsed = parseChatOutput('笑死[[DY_EMOJI:256945538]] {"messageId":"msg:abc"}', { emojiCatalog: [{ id: '256945538' }] });
  assert.equal(parsed.text, '笑死');
  assert.equal(parsed.emojiName, '256945538');
});
