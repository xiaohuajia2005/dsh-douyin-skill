// ============================================================
// 表情包要读出"它在对话里干什么"（2026-12-14）
//
// 旧链路的错不在"没看懂图"，而在**只给了图里有什么**：识别遍把火苗认成「火焰图标」，
// 联网也"验"到了，于是回复开始谈火苗；把困猫认成猫，于是开始谈猫眼睛。
// 这两起都丢了对方真正在说的事（续火花 / 还没弄完的活儿）。
//
// 所以这里锁三件事：
//   E1 现场两例：困猫要读成"嘴硬的反差"，火苗要读成"平台续火花"；
//   E2 角色分工：纯表情、问候、普通配图各走各的口径，深夜纯表情另有说法；
//   E3 无论哪种角色，carry 都必须"跟人不跟图"——先接态度、接上一轮，图细节最多一句。
// ============================================================
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { readEmoji, EMOJI_CARRY } from '../chat/emoji-reading.mjs';

const regressions = JSON.parse(readFileSync(new URL('./fixtures/emoji-regressions.json', import.meta.url), 'utf8'));
const at = hour => new Date(2026, 11, 14, hour, 30, 0).getTime();
// 白天与深夜用两个固定时刻，避免测试跟着机器时钟飘。
const NOON = at(12), NIGHT = at(23);

const emoji = (label = null, text = '') => ({ media: { type: 'emoji', label, text }, understandingScope: 'single-message-image' });

test('E1 回归现场：两起都会被复现的输入，读出来的作用要对', () => {
  for (const item of regressions.cases) {
    const reading = readEmoji({ observation: emoji(item.observation.label), messages: item.messages, now: NIGHT });
    assert.equal(reading.role, item.expectRole, `${item.id} 的作用判错了：${reading.role}`);
    for (const word of item.expectIntent) assert.ok(reading.intent.includes(word), `${item.id} 的 intent 缺「${word}」：${reading.intent}`);
    for (const word of item.expectCarry) assert.ok(reading.carry.includes(word), `${item.id} 的 carry 缺「${word}」`);
  }
});

test('E1 困猫不能读成"看图说话"：intent 里不能出现描述画面的诱导', () => {
  const reading = readEmoji({
    observation: emoji('困猫'),
    messages: [{ sender: 'outgoing', text: '早点睡，别熬夜了' }, { sender: 'incoming', text: '还在数据准备阶段' }],
    now: NIGHT,
  });
  assert.equal(reading.role, 'contrast');
  for (const word of ['可爱', '眼睛', '猫', '画面里', '描述']) {
    assert.ok(!reading.intent.includes(word), `intent 不该往画面引：${word}`);
  }
});

test('E2 纯表情分两种：白天的情绪、深夜的"懒得打字"', () => {
  const noon = readEmoji({ observation: emoji(null), messages: [{ sender: 'incoming', text: '' }], now: NOON });
  assert.equal(noon.role, 'reaction');
  assert.ok(noon.intent.includes('只递了一个情绪'));
  const night = readEmoji({ observation: emoji(null), messages: [], now: NIGHT });
  assert.equal(night.role, 'reaction');
  assert.ok(night.intent.includes('这个点'), '深夜只发一个表情，要说明多半是累，不是想聊图');
  assert.ok(night.intent.includes('主线还是上一句'));
});

test('E2 问候配表情、普通句子配表情，各走各的口径', () => {
  const greet = readEmoji({ observation: emoji(null), messages: [{ sender: 'incoming', text: '你好呀' }], now: NOON });
  assert.equal(greet.role, 'greet');
  assert.ok(greet.intent.includes('招呼'));
  const accompany = readEmoji({ observation: emoji(null), messages: [{ sender: 'incoming', text: '我今晚上还真又吃必胜客了' }], now: NOON });
  assert.equal(accompany.role, 'accompany');
  assert.ok(accompany.intent.includes('补语气'));
});

test('E2 平台图标带文字也算互动，不当内容聊', () => {
  const reading = readEmoji({ observation: emoji('火花'), messages: [{ sender: 'incoming', text: '困死了' }], now: NIGHT });
  assert.equal(reading.role, 'contrast', '文字已经在说困，先按反差读');
  const plain = readEmoji({ observation: emoji('火花'), messages: [{ sender: 'incoming', text: '在干嘛' }], now: NIGHT });
  assert.equal(plain.role, 'spark');
  assert.ok(plain.intent.includes('续火花'));
});

test('E3 硬规则：任何角色都跟人不跟图，图细节最多一句', () => {
  const roles = [
    readEmoji({ observation: emoji('火焰图标'), messages: [], now: NIGHT }),
    readEmoji({ observation: emoji('困猫'), messages: [{ sender: 'outgoing', text: '别熬夜' }], now: NIGHT }),
    readEmoji({ observation: emoji(null), messages: [{ sender: 'incoming', text: '你好呀' }], now: NOON }),
    readEmoji({ observation: emoji(null), messages: [{ sender: 'incoming', text: '刚下班' }], now: NOON }),
  ];
  for (const reading of roles) {
    assert.equal(reading.carry, EMOJI_CARRY);
    assert.ok(reading.carry.includes('先接对方这句话的态度'));
    assert.ok(reading.carry.includes('维持上一轮的话题或情绪线'));
    assert.ok(reading.carry.includes('最多顺带一句'));
    assert.ok(reading.carry.includes('不能反客为主另起话题'));
  }
});

test('E3 没 label、没文字、没上下文也不能崩，默认按情绪读', () => {
  const reading = readEmoji({ observation: { media: { type: 'emoji' } }, messages: undefined, now: NOON });
  assert.equal(reading.role, 'reaction');
  assert.ok(reading.intent.length > 10);
  assert.equal(readEmoji({}).role, 'reaction');
});
