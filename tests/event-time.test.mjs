import test from 'node:test';
import assert from 'node:assert/strict';
import { localDay, localStamp, localClock, dayLabel, groupEvents, summarizeEvent } from '../service/event-time.mjs';

// 固定基准：2026-11-26 22:09 北京时间 = 14:09 UTC。避免随运行时刻漂移。
const NOW = Date.parse('2026-11-26T14:09:00Z');

test('E1 跨零点的 UTC 时间要按北京时间归日', () => {
  assert.equal(localDay('2026-11-25T16:30:00Z'), '2026-11-26', 'UTC 16:30 是北京时间次日 00:30');
  assert.equal(localDay('2026-11-25T15:59:00Z'), '2026-11-25', 'UTC 15:59 是北京时间同日 23:59');
});

test('E2 时间戳给人读的形态是 MM-DD HH:mm', () => {
  assert.equal(localStamp('2026-11-25T14:59:47.675Z'), '11-25 22:59');
  assert.equal(localStamp('2026-11-26T13:52:24.941Z'), '11-26 21:52');
});

test('E3 事件行用 HH:mm:ss', () => {
  assert.equal(localClock('2026-11-26T13:52:24.941Z'), '21:52:24');
});

test('E4 无法解析的时间返回 null，不编一个时间出来', () => {
  for (const bad of ['', null, undefined, '昨天', '2026-13-45T99:00:00Z']) {
    assert.equal(localDay(bad), null);
    assert.equal(localStamp(bad), null);
  }
});

test('E5 日期标签只对今天/昨天/前天给中文，更早的显示日期', () => {
  assert.equal(dayLabel('2026-11-26', '2026-11-26'), '今天');
  assert.equal(dayLabel('2026-11-25', '2026-11-26'), '昨天');
  assert.equal(dayLabel('2026-11-24', '2026-11-26'), '前天');
  assert.equal(dayLabel('2026-11-20', '2026-11-26'), '2026-11-20');
});

test('E6 事件按天分组，最近的在前，组内最新在前', () => {
  const events = [
    { at: '2026-11-25T14:59:47.675Z', type: 'proactive.skipped' },
    { at: '2026-11-26T13:52:24.941Z', type: 'proactive.sent' },
    { at: '2026-11-26T13:50:51.937Z', type: 'service.started' },
  ];
  const groups = groupEvents(events, { now: NOW });
  assert.equal(groups.length, 2);
  assert.equal(groups[0].label, '今天');
  assert.deepEqual(groups[0].items.map(item => item.type), ['proactive.sent', 'service.started']);
  assert.equal(groups[1].label, '昨天');
  assert.equal(groups[1].items.length, 1);
});

test('E7 隔天的事件不会被并进今天那一组', () => {
  // 这正是误读的来源：昨天 22:59 的「只静置 1.1 小时」如果和今天混在一组，
  // 读起来就像"刚刚发生、只隔了一小时"。
  const events = [
    { at: '2026-11-25T14:59:47.675Z', type: 'proactive.skipped', reason: '最后一条只静置 1.1 小时，未到 2 小时。' },
    { at: '2026-11-26T13:52:24.941Z', type: 'proactive.sent' },
  ];
  const groups = groupEvents(events, { now: NOW });
  const today = groups.find(group => group.label === '今天');
  assert.equal(today.items.some(item => item.type === 'proactive.skipped'), false);
});

test('E8 空输入返回空分组，不抛错也不造数据', () => {
  assert.deepEqual(groupEvents([], { now: NOW }), []);
  assert.deepEqual(groupEvents(null, { now: NOW }), []);
});

test('E9 摘要只挑一个最要紧的字段，不把整份 JSON 摊开', () => {
  assert.equal(summarizeEvent({ type: 'proactive.sent', kind: 'greet', contextMessages: 1 }), 'proactive.sent · kind=greet contextMessages=1');
  assert.equal(summarizeEvent({ type: 'service.started' }), 'service.started');
});
