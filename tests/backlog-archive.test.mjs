// ============================================================
// 过期待答归档（2026-12-14）
//
// 现场：五个会话的 unanswered 里压着 52/17/13/11/12 条历史待答，
// 目标消息早就不在页面窗口里，mapBacklogMessages 永远映射不上，
// 积压重试二十次后整条会话被降成"人工核对，六小时后再试"。
//
// 归档只加一条 staleArchivedAt 标记，记录与审计都还在；
// 同时把 autoBacklog 的重试额度重置，让近期的项能继续按节奏重试。
// ============================================================
import test from 'node:test';
import assert from 'node:assert/strict';
import { archiveStaleBacklog, staleTimeOf, describeArchive, STALE_BACKLOG_DEFAULT_DAYS } from '../service/backlog-archive.mjs';
import { isOpenBacklogRecord } from '../evidence/backlog.mjs';

const NOW = Date.parse('2026-12-14T13:40:00.000Z');
const daysAgo = days => new Date(NOW - days * 86_400_000).toISOString();

const record = (phase, at, extra = {}) => ({ phase, at, incoming: [{ id: `msg:${phase}-${at}`, text: '嗯' }], archiveId: `id-${phase}`, ...extra });
const watermarks = () => ({
  version: 1,
  contacts: {
    'conv:old': {
      unanswered: [record('sending', daysAgo(10)), record('model', daysAgo(3), { skippedAt: daysAgo(3) })],
      autoBacklog: { version: 1, source: 'authorized-unsent-backlog-v1', retryCount: 20, state: 'needs-review', reason: 'waiting-backlog-evidence-or-outgoing', nextRetryAt: daysAgo(-0.25) },
    },
    'conv:mixed': {
      unanswered: [record('sending', daysAgo(5)), record('unqualified', new Date(NOW - 30 * 60_000).toISOString())],
    },
    'conv:fresh': { unanswered: [record('model', new Date(NOW - 5 * 60_000).toISOString())] },
    'conv:closed': { unanswered: [record('sending', daysAgo(9), { handledByUserAt: daysAgo(8) })] },
    'conv:done': { unanswered: [record('sending', daysAgo(9), { autoHandled: true })] },
  },
});

test('G1 超过窗口的开放待答被标成过期归档，记录本身保留', () => {
  const data = watermarks();
  const result = archiveStaleBacklog(data, { now: NOW, days: 1 });
  const list = data.contacts['conv:old'].unanswered;
  assert.equal(list.length, 2, '不能删记录');
  for (const item of list) {
    assert.ok(item.staleArchivedAt, '要留下归档时间');
    assert.equal(item.staleArchiveReason, 'stale-backlog-archived');
    assert.ok(item.incoming.length, '原文要留着，人工还得看');
  }
  assert.equal(result.summary.find(item => item.contactId === 'conv:old').archived, 2);
});

test('G2 归档后的记录不再算"开放待答"，积压判定不再被它拖住', () => {
  const data = watermarks();
  archiveStaleBacklog(data, { now: NOW, days: 1 });
  const list = data.contacts['conv:old'].unanswered;
  assert.equal(list.filter(isOpenBacklogRecord).length, 0);
  assert.equal(isOpenBacklogRecord(list[0]), false, 'evidence 层的口径要一致');
});

test('G3 窗口内的新待答不动，近期的还能正常重试', () => {
  const data = watermarks();
  archiveStaleBacklog(data, { now: NOW, days: 1 });
  const list = data.contacts['conv:mixed'].unanswered;
  assert.equal(list.filter(isOpenBacklogRecord).length, 1, '半小时前那条要留着');
  assert.equal(list.find(item => item.phase === 'unqualified').staleArchivedAt, undefined);
});

test('G4 自己已核对过、已经自动处理过的不再计入归档（它们本来就不是开放的）', () => {
  const data = watermarks();
  const result = archiveStaleBacklog(data, { now: NOW, days: 1 });
  const ids = result.summary.map(item => item.contactId);
  assert.deepEqual(ids.includes('conv:closed'), false, '人工核对过的不该再标一次');
  assert.deepEqual(ids.includes('conv:done'), false, '自动处理过的也不该再标');
});

test('G5 归档后把积压重试额度重置，六小时的等待被清掉', () => {
  const data = watermarks();
  archiveStaleBacklog(data, { now: NOW, days: 1 });
  const queue = data.contacts['conv:old'].autoBacklog;
  assert.equal(queue.retryCount, 0);
  assert.equal(queue.state, 'active');
  assert.equal(queue.nextRetryAt, undefined, '不能留着六小时后的时间');
  assert.equal(queue.reason, undefined);
});

test('G6 没有可归档的会话时不动任何人的积压状态', () => {
  const data = { contacts: { 'conv:fresh': { unanswered: [record('model', new Date(NOW - 60_000).toISOString())], autoBacklog: { retryCount: 7, nextRetryAt: daysAgo(-1) } } } };
  const result = archiveStaleBacklog(data, { now: NOW, days: 1 });
  assert.equal(result.summary.length, 0);
  assert.equal(data.contacts['conv:fresh'].autoBacklog.retryCount, 7);
});

test('G7 没有时间戳的老记录一并归档，不能让它永远挂着', () => {
  const data = { contacts: { 'conv:notime': { unanswered: [{ phase: 'sending', incoming: [] }] } } };
  const result = archiveStaleBacklog(data, { now: NOW, days: 1 });
  assert.equal(result.summary[0].archived, 1);
  assert.equal(staleTimeOf(data.contacts['conv:notime'].unanswered[0]), null);
});

test('G8 归档结果带原文快照，落盘后可以回查', () => {
  const data = watermarks();
  const result = archiveStaleBacklog(data, { now: NOW, days: 1 });
  const old = result.archived.find(item => item.contactId === 'conv:old');
  assert.equal(old.records.length, 2);
  assert.equal(old.records[0].phase, 'sending');
  assert.ok(Array.isArray(old.records[0].incoming));
  assert.equal(result.source, 'stale-backlog-archive-v1');
  assert.equal(result.days, 1);
});

test('G9 默认窗口是一天；摘要说得清动了多少条', () => {
  assert.equal(STALE_BACKLOG_DEFAULT_DAYS, 1);
  const data = watermarks();
  const result = archiveStaleBacklog(data, { now: NOW });
  const text = describeArchive(result);
  assert.ok(text.includes('共归档 3 条'), text);
  assert.ok(text.includes('· old：归档 2 条'), text);
  assert.ok(text.includes('· mixed：归档 1 条，剩 1 条在册'), text);
  assert.ok(describeArchive({ summary: [], cutoff: '' }).includes('没有超过窗口'));
});
