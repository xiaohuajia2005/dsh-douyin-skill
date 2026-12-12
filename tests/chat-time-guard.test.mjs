// ============================================================
// 跨天时间标记（2026-12-03）
//
// 背景：回复上下文会带上前几条历史，昨天聊过的吃喝、行程被原样送进今天的对话，
// 模型分不清日期就当成刚发生的事接着聊。现在给每条上下文加 [今天 19:51] /
// [12-02 21:14] 前缀，并用 TIME_GUARD 说明"只有今天或不带标记的才算刚发生"。
//
// 这组测试锁四件事，任何一条失守都会让模型重新把旧话当近况：
//   T1 跨天边界：今天 00:05 与昨天 23:55 必须分别落进两种格式；
//   T2 同日不同时：同一天的消息各带各的时刻，不能都写成"今天"；
//   T3 降级：没有时间戳、时间戳不可解析时，宁可不加前缀，也不写错日期；
//   T4 注入：TIME_GUARD 每次请求只出现一次，且带可执行的时间口径。
//
// 时间基准取测试开始时的一次 now：Date 边界（跨零点）无法注入假时钟，
// 所以断言用"今天的某个时:分"这种硬编码形式，不复制实现的判定逻辑。
// ============================================================
import test from 'node:test';
import assert from 'node:assert/strict';
import { ChatAgent, normalizeChatReplyText } from '../chat-agent.mjs';

const NOW = new Date();
const pad = value => String(value).padStart(2, '0');
const dayOf = date => `${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
const at = (dayOffset, hours, minutes) => new Date(NOW.getFullYear(), NOW.getMonth(), NOW.getDate() + dayOffset, hours, minutes, 0, 0);

function agentWith(text = '好') {
  const calls = [];
  const agent = new ChatAgent({
    config: { apiKey: 'k', baseUrl: 'https://api.example', model: 'm' },
    replyTokens: 512,
    replyProvider: async ({ system, messages, maxTokens }) => {
      calls.push({ system, messages, maxTokens });
      return { text };
    },
  });
  return { agent, calls };
}

const incoming = (id, text, extra = {}) => ({ id, sender: 'incoming', text, ...extra });

test('[time-guard] T1 跨天边界：今天 00:05 标「今天」，昨天 23:55 标日期', async () => {
  const { agent, calls } = agentWith();
  await agent.reply({ messages: [
    incoming('y', '昨天最后一句', { timestamp: at(-1, 23, 55).toISOString() }),
    incoming('t', '今天最早的一句', { timestamp: at(0, 0, 5).toISOString() }),
  ] });
  const payload = calls.at(-1).messages;
  assert.equal(payload[0].content, `[${dayOf(at(-1, 0, 0))} 23:55] 昨天最后一句`, '隔天的消息只写月-日，不能写「今天」');
  assert.equal(payload[1].content, '[今天 00:05] 今天最早的一句');
  assert.notEqual(dayOf(at(-1, 0, 0)), dayOf(at(0, 0, 0)), '昨天与今天的日期串必须不同（跨月/跨年时这条会先报）');
});

test('[time-guard] T2 同日不同时：各自带各自的时:分，不是笼统的「今天」', async () => {
  const { agent, calls } = agentWith();
  await agent.reply({ messages: [
    incoming('a', '早上那句', { timestamp: at(0, 8, 7).toISOString() }),
    incoming('b', '晚上那句', { timestamp: at(0, 19, 51).toISOString() }),
  ] });
  const payload = calls.at(-1).messages;
  assert.equal(payload[0].content, '[今天 08:07] 早上那句');
  assert.equal(payload[1].content, '[今天 19:51] 晚上那句');
});

test('[time-guard] T3 降级：没有时间戳或时间戳不可解析时不加前缀，正文原样', async () => {
  const { agent, calls } = agentWith();
  await agent.reply({ messages: [
    incoming('n1', '完全没有时间字段'),
    incoming('n2', '时间字段是垃圾', { timestamp: '不是时间' }),
    incoming('n3', '时间字段是空串', { timestamp: '' }),
    incoming('n4', '只有非法 sentAt', { sentAt: 'x' }),
  ] });
  const payload = calls.at(-1).messages;
  assert.deepEqual(payload.map(item => item.content), ['完全没有时间字段', '时间字段是垃圾', '时间字段是空串', '只有非法 sentAt']);
  for (const item of payload) assert.ok(!item.content.startsWith('['), '不该凭空造出日期前缀');
});

test('[time-guard] T3 备选时间字段：nativeCreatedAt / sentAt 也能取到时间', async () => {
  const { agent, calls } = agentWith();
  await agent.reply({ messages: [
    incoming('a', '走 nativeCreatedAt', { nativeCreatedAt: at(0, 12, 34).toISOString() }),
    incoming('b', '走 sentAt', { sentAt: at(0, 21, 8).toISOString() }),
  ] });
  const payload = calls.at(-1).messages;
  assert.equal(payload[0].content, '[今天 12:34] 走 nativeCreatedAt');
  assert.equal(payload[1].content, '[今天 21:08] 走 sentAt');
});

test('[time-guard] T3 自己发出去的消息同样带时间，不只对方那句', async () => {
  const { agent, calls } = agentWith();
  await agent.reply({ messages: [
    { id: 'o', sender: 'outgoing', text: '我先说的', timestamp: at(0, 9, 3).toISOString() },
    incoming('i', '你再说一句', { timestamp: at(0, 9, 5).toISOString() }),
  ] });
  const payload = calls.at(-1).messages;
  assert.equal(payload[0].content, '[今天 09:03] 我先说的');
  assert.equal(payload[0].role, 'assistant');
  assert.equal(payload[1].content, '[今天 09:05] 你再说一句');
});

test('[time-guard] T4 TIME_GUARD 每次请求只注入一次，且带可执行的时间口径', async () => {
  const { agent, calls } = agentWith();
  const messages = [incoming('i', '在干嘛', { timestamp: at(0, 19, 51).toISOString() })];
  await agent.reply({ messages });
  await agent.reply({ messages });
  assert.equal(calls.length, 2, '两次回复应各产生一次模型调用');
  for (const call of calls) {
    const occurrences = call.system.split('【时间判定（很重要）】').length - 1;
    assert.equal(occurrences, 1, `TIME_GUARD 应恰好出现一次，实际 ${occurrences} 次`);
    assert.ok(call.system.includes('只有「今天」或不带标记的消息才算刚发生'), '缺少判定口径');
    assert.ok(call.system.includes('[12-02 21:14]'), '缺少旧日期示例，模型不知道长什么样');
    assert.ok(call.system.includes('旧日期的消息可以自然提起'), '缺少"旧话只能当回忆"的用法说明');
  }
  assert.deepEqual(calls[0].system, calls[1].system, '同一上下文两次请求的 system 应完全一致，不累积');
});

test('[time-guard] T5 行首的时间标记在发出去之前剥掉，模型照抄的格式不能到对方手机里', () => {
  // 现场：模型把上下文前缀当正文抄出来 ——「[今天 21:04] 扭胯那下确实带感」。
  assert.equal(normalizeChatReplyText('[今天 21:04] 扭胯那下确实带感'), '扭胯那下确实带感');
  assert.equal(normalizeChatReplyText('[12-02 21:14] 上次说的那个展'), '上次说的那个展');
  assert.equal(normalizeChatReplyText('【今天 21:04】全角括号也要剥'), '全角括号也要剥');
  assert.equal(normalizeChatReplyText('[今天 9:03]只说一句'), '只说一句');
  // 多条消息每条都带标记时，逐行剥，保留换行结构。
  assert.equal(normalizeChatReplyText('[今天 21:04] 第一句\n[今天 21:05] 第二句'), '第一句\n第二句');
  // 正文中间提到的时间不是标记，不能误删。
  assert.equal(normalizeChatReplyText('我 21:04 才下班'), '我 21:04 才下班');
  assert.equal(normalizeChatReplyText('你说的 [今天 21:04] 我不懂'), '你说的 [今天 21:04] 我不懂');
  // 只剩标记时按空回复处理，不发空消息。
  assert.throws(() => normalizeChatReplyText('[今天 21:04]'), /为空/);
});

test('[time-guard] T6 TIME_GUARD 明确禁止把时间标记写进正文', async () => {
  const { agent, calls } = agentWith();
  await agent.reply({ messages: [incoming('i', '在干嘛', { timestamp: at(0, 19, 51).toISOString() })] });
  assert.ok(calls[0].system.includes('回复正文里绝对不要写'), '提示词缺少「正文不许写标记」的约束');
  assert.ok(calls[0].system.includes('也不要复述几点几分'), '提示词缺少「不要复述具体时刻」的约束');
});
