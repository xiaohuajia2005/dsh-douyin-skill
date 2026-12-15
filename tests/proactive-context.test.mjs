import test from 'node:test';
import assert from 'node:assert/strict';
import { greetEligibility, buildGreetMessages, describeGreetSkip, isPlatformNotice, GREET_CONTEXT_HOURS, CATCH_UP_MAX_AGE_HOURS } from '../service/proactive-context.mjs';

// 固定时钟，避免测试随时区或运行时刻漂移。
const NOW = Date.parse('2026-11-24T08:30:00+08:00');
const at = offsetHours => new Date(NOW - offsetHours * 3_600_000).toISOString();

const msg = (id, sender, text, offsetHours) => ({ id, sender, text, sentAt: at(offsetHours) });

test('G1 最后一条是对方发的，就不发问候（交给补答）', () => {
  const result = greetEligibility({ sender: 'incoming', at: at(3), now: NOW, minIdleHours: 2 });
  assert.equal(result.ok, false);
  assert.match(result.reason, /交给补答/);
});

test('G2 方向不明时不问候，不猜成本人发言', () => {
  for (const sender of ['unknown', '', null, undefined]) {
    assert.equal(greetEligibility({ sender, at: at(5), now: NOW, minIdleHours: 2 }).ok, false);
  }
});

test('G3 静置门槛是闭区间：正好 2 小时通过，差 6 秒就不通过', () => {
  assert.equal(greetEligibility({ sender: 'outgoing', at: at(2), now: NOW, minIdleHours: 2 }).ok, true);
  const justShort = new Date(NOW - 2 * 3_600_000 + 6_000).toISOString();
  assert.equal(greetEligibility({ sender: 'outgoing', at: justShort, now: NOW, minIdleHours: 2 }).ok, false);
});

test('G4 时间不可信时不问候', () => {
  for (const value of ['', null, undefined, '昨天下午', '2026-13-45T99:00:00Z']) {
    assert.equal(greetEligibility({ sender: 'outgoing', at: value, now: NOW, minIdleHours: 2 }).ok, false);
  }
});

test('G5 未来时间戳不可信，不当作"已静置很久"', () => {
  const future = new Date(NOW + 6 * 3_600_000).toISOString();
  assert.equal(greetEligibility({ sender: 'outgoing', at: future, now: NOW, minIdleHours: 2 }).ok, false);
});

test('G6 门槛为 0 时只要求本人发言', () => {
  assert.equal(greetEligibility({ sender: 'outgoing', at: at(0), now: NOW, minIdleHours: 0 }).ok, true);
});

test('C1 有时效内的对方消息时，只带这一条，不带本人发过的话', () => {
  const context = buildGreetMessages([
    msg('1', 'incoming', '三天前的旧话', 60),
    msg('2', 'outgoing', '我昨天回的半截话', 11),
    msg('3', 'incoming', '对方刚说的', 1),
  ], { now: NOW });
  assert.equal(context.length, 1);
  assert.equal(context[0].id, '3');
  assert.equal(context[0].text, '对方刚说的');
});

test('C2 时效内没有对方消息时，保留结构但剥掉正文、附件与引用', () => {
  const context = buildGreetMessages([
    msg('1', 'incoming', '很久以前的旧话', 72),
    msg('2', 'outgoing', '我的半截话', 10),
  ], { now: NOW });
  assert.equal(context.length, 1);
  assert.equal(context[0].id, '2');
  assert.equal(context[0].text, '');
  assert.equal(context[0].media, undefined);
  assert.equal(context[0].reference, undefined);
  assert.equal(context[0].sentAt, at(10), '结构信息要保留，便于链路判断方向与时间');
});

test('C3 本人消息永远不进问候上下文，哪怕在时效内', () => {
  const context = buildGreetMessages([
    msg('1', 'incoming', '对方说的', 2),
    msg('2', 'outgoing', '我刚说的', 0.5),
  ], { now: NOW });
  assert.equal(context.length, 1);
  assert.equal(context[0].sender, 'incoming');
  assert.equal(context[0].id, '1');
});

test('C4 空输入与非数组不抛错，返回空数组', () => {
  for (const value of [[], null, undefined, 'x', 42, {}]) {
    assert.deepEqual(buildGreetMessages(value, { now: NOW }), []);
  }
});

test('C5 时效窗口可调，默认值为 12 小时', () => {
  assert.equal(GREET_CONTEXT_HOURS, 12);
  const messages = [msg('1', 'incoming', '对方说的', 9), msg('2', 'outgoing', '我说的', 8)];
  assert.equal(buildGreetMessages(messages, { now: NOW }).length, 1);
  // 窗口收到 8 小时，那条 9 小时前的对方消息就不再算"最近".
  const tightened = buildGreetMessages(messages, { now: NOW, maxAgeHours: 8 });
  assert.equal(tightened[0].text, '', '超窗后退化为结构占位');
});

test('C6 附件消息在时效内时保留，交给上层决定要不要观察', () => {
  const context = buildGreetMessages([
    { id: '1', sender: 'incoming', sentAt: at(1), media: { type: 'shared-work', title: '作品' } },
  ], { now: NOW });
  assert.equal(context.length, 1);
  assert.deepEqual(context[0].media, { type: 'shared-work', title: '作品' });
});

// ---- 跳过原因必须能自证：说清哪一条、什么时候、隔了多久 ----
test('S1 静置不足时，原因里带被测量的那条消息的时间与差值', () => {
  const result = greetEligibility({ sender: 'outgoing', at: at(1), now: NOW, minIdleHours: 2 });
  assert.equal(result.code, 'idle');
  const text = describeGreetSkip(result, { sender: 'outgoing', stamp: '11-24 07:30' });
  assert.match(text, /^最后一条本人发出：11-24 07:30/);
  assert.match(text, /距今 1\.0 小时/);
  assert.match(text, /未到 2 小时/);
});

test('S2 对方还有话没回时，说清那条是对方何时发的', () => {
  const result = greetEligibility({ sender: 'incoming', at: at(5), now: NOW, minIdleHours: 2 });
  const text = describeGreetSkip(result, { sender: 'incoming', stamp: '11-24 03:30' });
  assert.match(text, /^最后一条对方发来：11-24 03:30/);
  assert.match(text, /交给补答/);
});

test('S3 只有日期没有时刻时，明说按当天最晚估算', () => {
  const result = greetEligibility({ sender: 'outgoing', at: at(1), now: NOW, minIdleHours: 2 });
  assert.equal(result.code, 'idle');
  const text = describeGreetSkip(result, { sender: 'outgoing', stamp: '11-23 23:59', precision: 'day' });
  assert.match(text, /按当天最晚估算/);
});

test('S4 拿不到时间时不编时间，直接说不发', () => {
  const result = greetEligibility({ sender: 'outgoing', at: '', now: NOW, minIdleHours: 2 });
  assert.equal(result.code, 'unknown-time');
  const text = describeGreetSkip(result, { sender: 'outgoing', stamp: null });
  assert.match(text, /时间不可用/);
  assert.doesNotMatch(text, /距今/);
});

// ---- 超窗死锁：对方发来但补答窗口已过，不能再"永久让路" ----
test('S5 对方最后一条仍在补答窗口内时，问候继续让路', () => {
  const result = greetEligibility({ sender: 'incoming', at: at(11.9), now: NOW, minIdleHours: 2, catchUpMaxAgeHours: 12 });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'incoming');
});

test('S6 对方最后一条超过补答窗口时，改为换话题重新开口', () => {
  const result = greetEligibility({ sender: 'incoming', at: at(56.9), now: NOW, minIdleHours: 2, catchUpMaxAgeHours: 12 });
  assert.equal(result.ok, true, '补答已经不管了，问候不能再让路，否则这位好友永远收不到消息');
  assert.equal(result.code, 'stale-incoming');
  assert.equal(Math.round(result.idleHours), 57);
  assert.match(result.reason, /超补答窗口/);
  const text = describeGreetSkip(result, { sender: 'incoming', stamp: '11-21 23:36' });
  assert.match(text, /超过补答窗口/);
  assert.match(text, /换话题重新开口/);
});

test('S7 补答窗口可按配置收紧或放宽，边界是闭区间', () => {
  // 正好等于窗口时仍归补答；多一秒才放行。
  const exact = greetEligibility({ sender: 'incoming', at: at(6), now: NOW, minIdleHours: 2, catchUpMaxAgeHours: 6 });
  assert.equal(exact.ok, false);
  const over = greetEligibility({ sender: 'incoming', at: at(6.01), now: NOW, minIdleHours: 2, catchUpMaxAgeHours: 6 });
  assert.equal(over.code, 'stale-incoming');
  // 放宽到 60 小时后，原来 56.9 小时那条又回到"交给补答"。
  const relaxed = greetEligibility({ sender: 'incoming', at: at(56.9), now: NOW, minIdleHours: 2, catchUpMaxAgeHours: 60 });
  assert.equal(relaxed.ok, false);
});

test('S8 未传补答窗口时用默认 12 小时，与 chat-catchup.json 默认值一致', () => {
  assert.equal(CATCH_UP_MAX_AGE_HOURS, 12);
  assert.equal(greetEligibility({ sender: 'incoming', at: at(11), now: NOW, minIdleHours: 2 }).ok, false);
  assert.equal(greetEligibility({ sender: 'incoming', at: at(13), now: NOW, minIdleHours: 2 }).code, 'stale-incoming');
});

test('S9 超窗放行也必须先有可信时间：未来时间戳不能骗出一次问候', () => {
  const future = new Date(NOW + 6 * 3_600_000).toISOString();
  const result = greetEligibility({ sender: 'incoming', at: future, now: NOW, minIdleHours: 2, catchUpMaxAgeHours: 12 });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'unknown-time');
});

test('C7 超窗问候不带旧正文：只留最后一条的结构，模型无从接旧话', () => {
  const messages = [
    msg('1', 'incoming', '你可以多嚼一嚼token', 56.9),
    msg('2', 'outgoing', '我的旧回话', 56),
  ];
  const context = buildGreetMessages(messages, { now: NOW });
  assert.equal(context.length, 1);
  assert.equal(context[0].id, '2', '超窗后回退到"最后一条"的结构占位');
  assert.equal(context[0].text, '', '旧正文必须剥空，否则模型会接着几天前的话说');
  assert.equal(context[0].media, undefined);
});

test('P1 平台互关提示不算对方的话，不占补答窗口', () => {
  assert.equal(isPlatformNotice('我们已互相关注，可以开始聊天了'), true);
  assert.equal(isPlatformNotice('嘿嘿'), false);
  assert.equal(isPlatformNotice(null), false);
  // 当作本人发言后，静置够 2 小时即可问候，而不是等 12 小时补答窗口过去。
  const treatedAsOwn = greetEligibility({ sender: 'outgoing', at: at(8), now: NOW, minIdleHours: 2, catchUpMaxAgeHours: 12 });
  assert.equal(treatedAsOwn.ok, true);
  assert.equal(treatedAsOwn.code, 'greet');
});
