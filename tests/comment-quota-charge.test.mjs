// tests/comment-quota-charge.test.mjs —— 评论配额与「评过这条了」只认真的点下发布
//
// 背景：2026-11-05 起 24 次尝试里 23 次没发出去（失败中位数 180ms，从没走到打字），
// 但每次尝试都扣了每日/单轮次数，还按 videoId 永久拉黑作品 —— 结果一天额度被空转吃光，
// 失败过的作品永远不能再评。现在的规则：
//   占位（reserved）和被拦在点发布之前的失败（not-sent，charged=false）不扣次数、不拉黑；
//   before-click 那一刻起（charged=true）才算一次发布，之后结论不明就按不确定处理、不许重发。

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AutonomousComments } from '../autonomous-comments.mjs';

const evidenceFor = videoId => `video:${videoId.padStart(64, '0')}`;
const DAY = Date.parse('2026-11-29T10:00:00+08:00');

function harness({ dailyLimit = 3, perSessionLimit = 3, post, sessionId = 'session-1', clock = DAY } = {}) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-comment-quota-'));
  const runId = 'run-1';
  const videos = new Map();
  let now = clock;
  fs.writeFileSync(path.join(stateDir, 'comments-policy.json'), JSON.stringify({ version: 1, enabled: true, dailyLimit, perSessionLimit }));
  fs.writeFileSync(path.join(stateDir, 'watch-loop.lock'), JSON.stringify({ pid: process.pid, runId, source: 'api', sessionId, status: 'running' }));
  const observe = videoId => {
    if (!videos.has(videoId)) videos.set(videoId, { id: evidenceFor(videoId), videoId, url: `https://www.douyin.com/video/${videoId}`, sources: ['api'], privacy: 'internal-reference', visibility: 'account-visible-unverified' });
    return videos.get(videoId);
  };
  const comments = new AutonomousComments({
    personaMemory: { snapshot: () => ({ recentObservations: [...videos.values()] }) },
    videoLimits: { state: () => ({ allowed: true, session: { id: sessionId, status: 'active' } }) },
    stateDir, source: 'api', now: () => now, post,
  });
  return {
    comments, stateDir, runId, observe,
    setNow: value => { now = value; },
    attempt: (videoId, text = '这一段的节奏挺稳。') => comments.comment({ evidenceId: observe(videoId).id, videoId, text }, { watchRunId: runId }),
    ledger: () => JSON.parse(fs.readFileSync(path.join(stateDir, 'comments-ledger.json'), 'utf8')),
  };
}

// 走到「找输入框」就失败：一次 authorize 都没拿到，等于从没点过发布。
const failBeforeClick = reason => async ({ expectedVideoId }) => ({ confirmed: false, videoId: expectedVideoId, reason });
// 正常发布：prepare → before-click → 回一个可核对的评论编号。
const clickAndConfirm = async ({ expectedVideoId }, { authorize }) => {
  authorize({ phase: 'prepare', videoId: expectedVideoId });
  authorize({ phase: 'monitor', videoId: expectedVideoId });
  authorize({ phase: 'before-click', videoId: expectedVideoId });
  return { confirmed: true, videoId: expectedVideoId, commentId: 'cid-1' };
};

test('Q1 没点成发布的失败：不扣每日、不扣单轮，次数仍全额', async () => {
  const h = harness({ dailyLimit: 1, perSessionLimit: 1, post: failBeforeClick('当前页面没有唯一可核对的评论输入框') });
  const result = await h.attempt('7000000000000000001');
  assert.equal(result.confirmed, false);
  const state = h.comments.state();
  assert.equal(state.daily.attempts, 0, '没点发布不算次数');
  assert.equal(state.daily.remaining, 1, '额度不该被空转消耗');
  assert.equal(state.session.attempts, 0);
  assert.equal(state.session.remaining, 1, '单轮次数同样不扣');
  assert.equal(state.daily.tries, 1, '尝试次数照实记录，方便看有几条没发出去');
  assert.equal(h.ledger().operations[0].charged, false);
});

test('Q2 没点成发布的作品不被拉黑：同一作品可以再试，且第二次能正常发出', async () => {
  let calls = 0;
  const h = harness({ dailyLimit: 2, perSessionLimit: 2, post: async (payload, { authorize }) => {
    calls += 1;
    if (calls === 1) return failBeforeClick('评论输入框没有就绪')(payload);
    return clickAndConfirm(payload, { authorize });
  } });
  assert.equal((await h.attempt('7000000000000000001')).confirmed, false);
  const second = await h.attempt('7000000000000000001');
  assert.equal(second.confirmed, true, '同一作品换成详情页后应能重试成功');
  assert.equal(h.comments.state().daily.attempts, 1, '只有真正点下发布的那次计一次');
});

test('Q3 点下发布即扣一次，同一作品之后跨日也不再重复发布', async () => {
  const h = harness({ dailyLimit: 3, perSessionLimit: 3, post: clickAndConfirm });
  assert.equal((await h.attempt('7000000000000000001')).confirmed, true);
  assert.equal(h.comments.state().daily.attempts, 1);
  assert.equal(h.ledger().operations[0].charged, true);
  h.setNow(DAY + 86_400_000);
  await assert.rejects(() => h.attempt('7000000000000000001'), /同一作品已点击发布过评论/, '点过发布的作品不能跨日重发');
});

test('Q4 每日上限按点击计：一次发布后当天额度用尽', async () => {
  const h = harness({ dailyLimit: 1, perSessionLimit: 3, post: clickAndConfirm });
  await h.attempt('7000000000000000001');
  assert.equal(h.comments.state().daily.remaining, 0);
  await assert.rejects(() => h.attempt('7000000000000000002'), /每日或单轮次数已用完/);
});

test('Q5 单轮上限按点击计：另一条作品同样被单轮次数拦住', async () => {
  const h = harness({ dailyLimit: 5, perSessionLimit: 1, post: clickAndConfirm });
  await h.attempt('7000000000000000001');
  assert.equal(h.comments.state().session.remaining, 0);
  await assert.rejects(() => h.attempt('7000000000000000002'), /每日或单轮次数已用完/);
});

test('Q6 不拉黑不等于无限重试：同一作品本轮最多试 3 次', async () => {
  const h = harness({ dailyLimit: 5, perSessionLimit: 3, post: failBeforeClick('评论输入框没有就绪') });
  for (let index = 0; index < 3; index += 1) assert.equal((await h.attempt('7000000000000000001')).confirmed, false);
  await assert.rejects(() => h.attempt('7000000000000000001'), /本轮已尝试 3 次/, '第 4 次应当停手，避免空转');
  assert.equal(h.comments.state().daily.attempts, 0, '空转 3 次仍然没扣配额');
});

test('Q7 旧账本没有 charged：按状态推断，not-sent 退回额度且可重评，confirmed 仍拦重复', async () => {
  const h = harness({ dailyLimit: 2, perSessionLimit: 2, post: failBeforeClick('评论输入框没有就绪') });
  const legacy = (operationId, videoId, status, extra) => ({ operationId, evidenceId: evidenceFor(videoId), videoId, text: '这一段的节奏挺稳。', day: '2026-11-29', sessionId: 'session-1', runId: 'run-1', source: 'api', pid: process.pid, status, startedAt: '2026-11-29T01:00:00.000Z', completedAt: '2026-11-29T01:00:00.180Z', ...extra });
  fs.writeFileSync(path.join(h.stateDir, 'comments-ledger.json'), JSON.stringify({
    version: 1, days: { '2026-11-29': 2 }, sessions: { 'session-1': 2 },
    operations: [legacy('op-not-sent', '7000000000000000001', 'not-sent'), legacy('op-confirmed', '7000000000000000002', 'confirmed', { commentId: 'cid-old' })],
  }));
  const state = h.comments.state();
  assert.equal(state.daily.attempts, 1, '只有当年真的发出去的那条计数');
  assert.equal(state.daily.remaining, 1, '23 次空转不该把额度吃光');
  assert.equal(state.daily.tries, 2);
  assert.equal((await h.attempt('7000000000000000001')).confirmed, false, '历史 not-sent 的作品允许重评');
  assert.equal(h.ledger().operations.find(item => item.operationId === 'op-not-sent').charged, false, '写回时补齐 charged 字段');
  await assert.rejects(() => h.attempt('7000000000000000002'), /同一作品已点击发布过评论/, '历史 confirmed 的作品仍然拦重复');
});

test('Q8 发布标记与状态对不上视为账本损坏，不继续评论', () => {
  const h = harness({ post: clickAndConfirm });
  fs.writeFileSync(path.join(h.stateDir, 'comments-ledger.json'), JSON.stringify({
    version: 1, days: {}, sessions: {},
    operations: [{ operationId: 'op-1', evidenceId: evidenceFor('7000000000000000001'), videoId: '7000000000000000001', text: '这一段的节奏挺稳。', day: '2026-11-29', sessionId: 'session-1', runId: 'run-1', source: 'api', pid: process.pid, status: 'not-sent', charged: true, startedAt: '2026-11-29T01:00:00.000Z' }],
  }));
  assert.throws(() => h.comments.state(), /发布标记与状态不一致/);
});

test('Q9 同一作品出现两条已点击发布的记录：判为损坏，不猜哪条是对的', () => {
  const h = harness({ post: clickAndConfirm });
  const item = (operationId, extra) => ({ operationId, evidenceId: evidenceFor('7000000000000000001'), videoId: '7000000000000000001', text: '这一段的节奏挺稳。', day: '2026-11-29', sessionId: 'session-1', runId: 'run-1', source: 'api', pid: process.pid, charged: true, startedAt: '2026-11-29T01:00:00.000Z', ...extra });
  fs.writeFileSync(path.join(h.stateDir, 'comments-ledger.json'), JSON.stringify({
    version: 1, days: { '2026-11-29': 2 }, sessions: { 'session-1': 2 },
    operations: [item('op-1', { status: 'confirmed', commentId: 'cid-1' }), item('op-2', { status: 'uncertain' })],
  }));
  assert.throws(() => h.comments.state(), /同一作品存在多条已点击发布/);
});

test('Q10 人工核对为「没发出去」：退回这次额度，作品可以重评', async () => {
  const h = harness({ dailyLimit: 1, perSessionLimit: 1, post: failBeforeClick('评论输入框没有就绪') });
  const entry = { operationId: 'op-uncertain', evidenceId: evidenceFor('7000000000000000001'), videoId: '7000000000000000001', text: '这一段的节奏挺稳。', day: '2026-11-29', sessionId: 'session-1', runId: 'run-1', source: 'api', pid: process.pid, status: 'uncertain', charged: true, startedAt: '2026-11-29T01:00:00.000Z' };
  fs.writeFileSync(path.join(h.stateDir, 'comments-ledger.json'), JSON.stringify({ version: 1, days: { '2026-11-29': 1 }, sessions: { 'session-1': 1 }, operations: [entry] }));
  assert.equal(h.comments.state().daily.remaining, 0, '核对之前这次点击仍占额度');
  h.comments.resolve({ operationId: 'op-uncertain', outcome: 'not-sent' }, { explicit: true });
  const state = h.comments.state();
  assert.equal(state.daily.attempts, 0, '核到没发出去就退回额度');
  assert.equal(state.daily.remaining, 1);
  assert.equal(state.paused, false);
  assert.equal((await h.attempt('7000000000000000001')).confirmed, false, '核实没发出去的作品允许重评');
});

test('Q11 人工核对为「其实已经发出去了」：补记一次发布，之后不许重评', async () => {
  const h = harness({ dailyLimit: 2, perSessionLimit: 2, post: clickAndConfirm });
  const entry = { operationId: 'op-reserved', evidenceId: evidenceFor('7000000000000000001'), videoId: '7000000000000000001', text: '这一段的节奏挺稳。', day: '2026-11-29', sessionId: 'session-1', runId: 'run-1', source: 'api', pid: process.pid, status: 'reserved', charged: false, startedAt: '2026-11-29T01:00:00.000Z' };
  fs.writeFileSync(path.join(h.stateDir, 'comments-ledger.json'), JSON.stringify({ version: 1, days: { '2026-11-29': 0 }, sessions: { 'session-1': 0 }, operations: [entry] }));
  h.comments.resolve({ operationId: 'op-reserved', outcome: 'confirmed' }, { explicit: true });
  assert.equal(h.comments.state().daily.attempts, 1, '核对确认真发出去就必须计一次');
  await assert.rejects(() => h.attempt('7000000000000000001'), /同一作品已点击发布过评论/);
});
