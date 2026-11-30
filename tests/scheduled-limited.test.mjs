// ============================================================
// 定时自动观看：额度/时段结束（limited）不得记成故障
//
// 背景：`checkVideoLimits()` 的时段/额度拦截原先抛的是不带任何标记的普通 Error，
// 整轮因此以 `failed` 收尾，定时任务把它当成「异常停止」：界面上打红字、自检
// 报「最近一次自动启动未完成」，并且这一轮的 slot 被作废、本时段不再重试。
//
// 现在该错误带 `watchStatus: 'limited'`，回执也新增 `limited` 状态。这里把
// 四条语义钉住：记 limited、不写 lastError、同 slot 不重启、真故障仍记 failed。
// ============================================================
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ScheduledWatch, scheduledSlot } from '../scheduled-watch.mjs';

const NOW = Date.parse('2026-11-30T12:00:00.000Z'); // 上海 20:00
const POLICY = { windows: ['00:00-24:00'], weekendWindows: null, dailyMinutes: null, dailyRequests: 30 };
const SLOT = scheduledSlot(POLICY, NOW);

function harness(t, { runs = [], watch = {}, startRound, allowed = true, reason = '' } = {}) {
  const stateDir = mkdtempSync(path.join(tmpdir(), 'dsh-schedule-limited-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  writeFileSync(path.join(stateDir, 'watch-schedule-policy.json'), JSON.stringify({ enabled: true }));
  writeFileSync(path.join(stateDir, 'watch-schedule-runs.json'), JSON.stringify({ version: 1, runs }));
  const calls = { startRound: 0 };
  const schedule = new ScheduledWatch({
    stateDir,
    source: 'dsh',
    now: () => NOW,
    getVideoLimits: async () => ({ state: () => ({ allowed, reason, policy: POLICY, session: { id: 's1', status: 'active' } }) }),
    getWatchState: async () => ({ running: false, status: 'stopped', lastError: '', ...watch }),
    startRound: async () => {
      calls.startRound++;
      return startRound ? startRound() : { sessionId: 's1' };
    },
  });
  const ledger = () => JSON.parse(readFileSync(path.join(stateDir, 'watch-schedule-runs.json'), 'utf8'));
  return { stateDir, calls, schedule, ledger };
}

test('L1 本轮以 limited 结束时，回执记 limited + reason，且不写 lastError', async t => {
  const h = harness(t, {
    runs: [{ id: 'r1', key: SLOT.key, status: 'started', startedAt: '2026-11-30T11:55:00.000Z' }],
    watch: { status: 'limited', lastError: '今天的观看模型请求次数已用完，等待上海时间次日恢复。' },
  });
  assert.equal(h.schedule.state().lastError, '', '前置：未结束前不应有错误');

  await h.schedule.perform();

  const entry = h.ledger().runs.at(-1);
  assert.equal(entry.status, 'limited');
  assert.equal(entry.reason, '今天的观看模型请求次数已用完，等待上海时间次日恢复。');
  assert.equal('error' in entry, false, 'limited 不是故障，不能写 error 字段');
  assert.equal(h.calls.startRound, 0, '同一轮已结束，不应再启动新的轮次');

  const state = h.schedule.state();
  assert.equal(state.lastError, '', '额度用完不该触发「异常停止」告警');
  assert.match(state.lastNote, /请求次数已用完/);
});

test('L2 同一时段已有 limited 回执时不再自动重启', async t => {
  const h = harness(t, {
    runs: [{ id: 'r1', key: SLOT.key, status: 'limited', reason: '今天的观看模型请求次数已用完，等待上海时间次日恢复。' }],
  });
  await h.schedule.perform();
  assert.equal(h.calls.startRound, 0);
  assert.equal(h.ledger().runs.length, 1);
});

test('L3 startRound 直接抛 limited 时记为 limited 且不上抛', async t => {
  const h = harness(t, {
    startRound: () => {
      throw Object.assign(new Error('今天的观看模型请求次数已用完，等待上海时间次日恢复。'), { watchStatus: 'limited', status: 409 });
    },
  });
  await h.schedule.perform();
  const entry = h.ledger().runs.at(-1);
  assert.equal(entry.status, 'limited');
  assert.match(entry.reason, /请求次数已用完/);
  assert.equal(h.schedule.state().lastError, '');
});

test('L4 真正的失败仍记 failed 并保留原因，不被 limited 改写', async t => {
  const h = harness(t, {
    runs: [{ id: 'r1', key: SLOT.key, status: 'started', startedAt: '2026-11-30T11:55:00.000Z' }],
    watch: { status: 'failed', lastError: 'page.evaluate: Error: 换片控件已变化，未安装输入核对。' },
  });
  await h.schedule.perform();

  const entry = h.ledger().runs.at(-1);
  assert.equal(entry.status, 'failed');
  assert.match(entry.error, /换片控件已变化/);
  const state = h.schedule.state();
  assert.match(state.lastError, /换片控件已变化/);
  assert.equal(state.lastNote, '', '失败不该走 limited 的中性提示');
});

test('L5 重新保存允许观看会把 limited 回执清成 acknowledged，使本时段可重试', async t => {
  const h = harness(t, {
    runs: [{ id: 'r1', key: SLOT.key, status: 'limited', reason: '今天的观看模型请求次数已用完，等待上海时间次日恢复。' }],
  });
  h.schedule.configure({ enabled: true }, { explicit: true });
  assert.equal(h.ledger().runs.at(-1).status, 'acknowledged');
  assert.equal(h.schedule.state().lastNote, '');
});

test('L6 回执校验接受 limited，仍拒绝未知状态', async t => {
  const ok = harness(t, { runs: [{ id: 'r1', key: SLOT.key, status: 'limited' }] });
  assert.doesNotThrow(() => ok.schedule.state());

  const bad = harness(t, { runs: [{ id: 'r1', key: SLOT.key, status: 'paused' }] });
  assert.throws(() => bad.schedule.state(), /回执损坏/);
});

test('L7 昨天留下的 limited 原因不再显示在今天', async t => {
  const h = harness(t, {
    runs: [{ id: 'r1', key: 'old-slot', status: 'limited', reason: '昨天的观看模型请求次数已用完。', completedAt: '2026-11-29T12:00:00.000Z' }],
  });
  assert.equal(h.schedule.state().lastNote, '', '跨日的额度原因会误导，只显示当天');
});

// ------------------------------------------------------------
// 额度用尽时 allowed 立刻变 false。收尾若排在 allowed 闸门之后，
// 就永远走不到 —— 回执会一直停在 started，limited 原因也不显示。
// ------------------------------------------------------------
const QUOTA = '今天的观看模型请求次数已用完，等待上海时间次日恢复。';

test('L8 额度已用尽（allowed=false）时仍要把 started 收成 limited', async t => {
  const h = harness(t, {
    allowed: false,
    reason: QUOTA,
    runs: [{ id: 'r1', key: SLOT.key, status: 'started', startedAt: '2026-11-30T11:55:00.000Z' }],
    watch: { status: 'limited', lastError: QUOTA },
  });

  await h.schedule.perform();

  const entry = h.ledger().runs.at(-1);
  assert.equal(entry.status, 'limited', 'allowed=false 不该挡住收尾');
  assert.equal(entry.reason, QUOTA);
  assert.equal('error' in entry, false);
  assert.equal(h.calls.startRound, 0);
  assert.match(h.schedule.state().lastNote, /请求次数已用完/);
});

test('L9 过期时段遗留的 started 也会在额度用尽后收尾成 limited', async t => {
  const h = harness(t, {
    allowed: false,
    reason: QUOTA,
    runs: [{ id: 'r1', key: 'expired-slot', expiresAt: NOW - 60000, status: 'started', startedAt: '2026-11-30T09:00:00.000Z' }],
    watch: { status: 'limited', lastError: QUOTA },
  });

  await h.schedule.perform();

  const entry = h.ledger().runs.at(-1);
  assert.equal(entry.status, 'limited', '已过期的 started 不该永久挂着');
  assert.equal(h.calls.startRound, 0);
});

test('L10 allowed=false 但本轮仍在跑时不得收尾', async t => {
  const h = harness(t, {
    allowed: false,
    reason: QUOTA,
    runs: [{ id: 'r1', key: SLOT.key, status: 'started', startedAt: '2026-11-30T11:55:00.000Z' }],
    watch: { running: true, status: 'running', lastError: '' },
  });

  await h.schedule.perform();

  assert.equal(h.ledger().runs.at(-1).status, 'started', '还在跑就别动回执');
  assert.equal(h.calls.startRound, 0);
});

test('L11 allowed=false 且没有待收尾记录时什么都不做', async t => {
  const h = harness(t, { allowed: false, reason: QUOTA, watch: { status: 'limited', lastError: QUOTA } });

  await h.schedule.perform();

  assert.equal(h.ledger().runs.length, 0, '不得凭空补一条回执');
  assert.equal(h.calls.startRound, 0, '额度用尽不得启动新一轮');
});
