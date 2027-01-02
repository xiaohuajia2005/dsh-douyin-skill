import test from 'node:test';
import assert from 'node:assert/strict';
import { stableMessagesSignature } from '../chat-browser.mjs';

// 2026-12-22 回归：相对时间标签（“N 分钟前”“刚刚”等）解析出的毫秒级时间戳每次采样都漂移，
// 不能进入会话快照稳定性签名；正文/方向/顺序/媒体/绝对时间仍必须逐字段比较。

const relative = (text, timestamp, raw = '9分钟前', source = 'message-time') => ({
  nativeId: 'msg:fixed', direction: 'incoming', text, kind: 'text', media: null,
  timestamp, order: 3, domPosition: 3, dateEvidence: { raw, kind: 'absolute', source, precision: 'minute' },
});

test('R1 相对时间戳毫秒级漂移不影响签名相等（“N 分钟前”）', () => {
  const a = [relative('你会写代码吗？', '2026-12-22T10:28:00.100Z', '9分钟前')];
  const b = [relative('你会写代码吗？', '2026-12-22T10:28:00.850Z', '9分钟前')];
  assert.notEqual(a[0].timestamp, b[0].timestamp);
  assert.equal(stableMessagesSignature(a), stableMessagesSignature(b), '相对时间漂移不应让快照永不收敛');
});

test('R2 “刚刚”“N 小时前”“N 天前”以及分组时间标签同样归一；分组标签由相对时间派生时也归一', () => {
  for (const raw of ['刚刚', '1 分钟前', '2小时前', '3 天前']) {
    const a = [relative('x', '2026-12-22T10:00:00.001Z', raw)];
    const b = [relative('x', '2026-12-22T10:00:05.999Z', raw)];
    assert.equal(stableMessagesSignature(a), stableMessagesSignature(b), raw);
  }
  const g1 = [{ ...relative('x', '2026-12-22T10:00:00.001Z', '3小时前'), dateEvidence: { raw: '3小时前', kind: 'absolute', source: 'group-label', precision: 'minute' } }];
  const g2 = [{ ...relative('x', '2026-12-22T10:00:07.001Z', '3小时前'), dateEvidence: { raw: '3小时前', kind: 'absolute', source: 'group-label', precision: 'minute' } }];
  assert.equal(stableMessagesSignature(g1), stableMessagesSignature(g2), 'group-label 相对时间');
});

test('R3 正文、方向、顺序、媒体变化仍然让签名不同（没有放宽真实变化）', () => {
  const base = [relative('你会写代码吗？', '2026-12-22T10:28:00.100Z')];
  const same = () => structuredClone(base);
  const textChanged = same(); textChanged[0].text = '你会写代码吗?';
  const dirChanged = same(); dirChanged[0].direction = 'outgoing';
  const orderChanged = same(); orderChanged[0].order = 4;
  const mediaChanged = same(); mediaChanged[0].media = { type: 'shared-work', videoId: '1' };
  const appended = [...same(), relative('新消息', '2026-12-22T10:28:00.100Z', '8分钟前')];
  for (const [label, changed] of [['text', textChanged], ['direction', dirChanged], ['order', orderChanged], ['media', mediaChanged], ['append', appended]]) {
    assert.notEqual(stableMessagesSignature(base), stableMessagesSignature(changed), label);
  }
});

test('R4 绝对时间（“今天 HH:mm”/原生属性时间戳）仍然参与比较', () => {
  const todayA = [{ ...relative('x', '2026-12-22T04:00:00.000Z', '今天 12:00'), dateEvidence: { raw: '今天 12:00', kind: 'today', source: 'message-time', precision: 'minute' } }];
  const todayB = [{ ...relative('x', '2026-12-22T04:01:00.000Z', '今天 12:01'), dateEvidence: { raw: '今天 12:01', kind: 'today', source: 'message-time', precision: 'minute' } }];
  assert.notEqual(stableMessagesSignature(todayA), stableMessagesSignature(todayB), '绝对时间变化必须可见');
  const attrA = [{ ...relative('x', '2026-12-22T04:00:00.000Z', '9分钟前'), dateEvidence: { raw: '9分钟前', kind: 'absolute', source: 'message-attribute', precision: 'minute' } }];
  const attrB = [{ ...relative('x', '2026-12-22T04:00:01.000Z', '9分钟前'), dateEvidence: { raw: '9分钟前', kind: 'absolute', source: 'message-attribute', precision: 'minute' } }];
  assert.notEqual(stableMessagesSignature(attrA), stableMessagesSignature(attrB), '原生消息属性时间戳不是相对标签推导的，不应被吞掉');
});

test('R6 没有自身时间证据、继承上一条相对时间戳的消息（unverified-group-label）同样归一', () => {
  // 复现 2026-12-22 现场：idx12 带“刚刚”派生 timestamp；idx13/14 dateEvidence.raw 为空、source=unverified-group-label，
  // 它们的 timestamp 继承 previousTime 的毫秒漂移。
  const mk = (t) => [
    relative('上一条', t, '刚刚'),
    { ...relative('继承消息', t, ''), dateEvidence: { raw: '', kind: 'unknown', source: 'unverified-group-label' } },
  ];
  assert.equal(stableMessagesSignature(mk('2026-12-22T10:49:39.100Z')), stableMessagesSignature(mk('2026-12-22T10:49:39.950Z')));
  const a = mk('2026-12-22T10:49:39.100Z'); a[1].text = '正文变了';
  assert.notEqual(stableMessagesSignature(a), stableMessagesSignature(mk('2026-12-22T10:49:39.100Z')), '继承时间归一但正文仍比较');
});

test('R5 非数组/空输入安全返回', () => {
  assert.equal(stableMessagesSignature(null), '[]');
  assert.equal(stableMessagesSignature([]), '[]');
});
