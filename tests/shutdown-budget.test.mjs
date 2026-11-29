import test from 'node:test';
import assert from 'node:assert/strict';
import { createShutdownBudget, formatShutdownReport, withShutdownBudget, SHUTDOWN_TOTAL_MS, SHUTDOWN_STEP_MS } from '../service/shutdown-budget.mjs';

// 预算里的兜底计时器是 unref 的（生产上为了不拖住宿主退出），单测进程没有别的 handle，
// 事件循环会空掉把用例取消。这里留一个句柄模拟宿主，等价于真实的 HTTP 服务还在跑。
const keepAlive = setInterval(() => {}, 1000);
test.after(() => clearInterval(keepAlive));

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

test('S1 正常步骤全部 done，报告里没有超时项', async () => {
  const budget = createShutdownBudget();
  const first = await budget.step('a', async () => { await sleep(5); return 1; });
  const second = await budget.step('b', () => 2);
  assert.equal(first.outcome, 'done');
  assert.equal(first.value, 1);
  assert.equal(second.value, 2);
  const report = budget.report();
  assert.deepEqual(report.timedOut, []);
  assert.deepEqual(report.steps.map(item => item.outcome), ['done', 'done']);
});

test('S2 单步超时只记 timeout，不抛错，后续步骤照做', async () => {
  const budget = createShutdownBudget({ totalMs: 500 });
  const stalled = await budget.step('卡住的浏览器', () => new Promise(() => {}), 20);
  assert.equal(stalled.outcome, 'timeout');
  assert.equal(stalled.error, undefined);
  const after = await budget.step('后续清理', () => 'ok');
  assert.equal(after.outcome, 'done');
  assert.equal(after.value, 'ok');
  assert.deepEqual(budget.report().timedOut, ['卡住的浏览器']);
});

test('S3 总预算耗尽后，后续步骤直接 skipped，不再各自计时', async () => {
  const budget = createShutdownBudget({ totalMs: 30 });
  const first = await budget.step('吃满预算', () => new Promise(() => {}), 1000);
  assert.equal(first.outcome, 'timeout');
  assert.equal(budget.remaining(), 0);
  assert.equal(budget.expired, true);
  const second = await budget.step('来不及做的事', () => 'never', 1000);
  assert.equal(second.outcome, 'skipped');
  const report = budget.report();
  assert.deepEqual(report.timedOut, ['吃满预算', '来不及做的事']);
  assert.equal(report.steps.at(-1).waitedMs, 0);
});

test('S4 动作自己抛错记 failed 并带回原始错误，不影响后面的步骤', async () => {
  const budget = createShutdownBudget();
  const boom = new Error('浏览器已断开');
  const failed = await budget.step('坏掉的一步', () => { throw boom; });
  assert.equal(failed.outcome, 'failed');
  assert.equal(failed.error, boom);
  const next = await budget.step('还能继续', () => 'ok');
  assert.equal(next.outcome, 'done');
  const report = budget.report();
  assert.deepEqual(report.timedOut, []);
  assert.equal(report.steps[0].error, boom);
});

test('S5 单步上限不会超过剩余总预算', async () => {
  const budget = createShutdownBudget({ totalMs: 40 });
  const started = Date.now();
  const result = await budget.step('单步要 10 秒', () => new Promise(() => {}), 10_000);
  const elapsed = Date.now() - started;
  assert.equal(result.outcome, 'timeout');
  assert.ok(elapsed >= 35 && elapsed < 500, `实际等了 ${elapsed}ms，应贴近总预算 40ms`);
});

test('S6 remaining 不会为负，expired 随预算走', async () => {
  const budget = createShutdownBudget({ totalMs: 20 });
  assert.ok(budget.remaining() <= 20 && budget.remaining() > 0);
  assert.equal(budget.expired, false);
  await sleep(30);
  assert.equal(budget.remaining(), 0);
  assert.equal(budget.expired, true);
});

test('S7 withShutdownBudget 兜底不会无限等，且带回报告', async () => {
  const started = Date.now();
  const result = await withShutdownBudget(() => new Promise(() => {}), { totalMs: 25, label: '单独的 close' });
  const elapsed = Date.now() - started;
  assert.equal(result.outcome, 'timeout');
  assert.deepEqual(result.report.timedOut, ['单独的 close']);
  assert.ok(elapsed < 500, `实际等了 ${elapsed}ms`);
});

test('S8 摘要只列步骤与耗时，超时步骤一眼能对上', () => {
  const summary = formatShutdownReport({
    totalMs: SHUTDOWN_TOTAL_MS,
    remainingMs: 0,
    timedOut: ['core.browser'],
    steps: [
      { label: 'core.queue', waitedMs: 3, outcome: 'done' },
      { label: 'core.browser', waitedMs: SHUTDOWN_STEP_MS, outcome: 'timeout' },
    ],
  });
  assert.match(summary, new RegExp(`关闭预算 ${SHUTDOWN_TOTAL_MS}ms`));
  assert.match(summary, /core\.browser:timeout/);
  assert.match(summary, /core\.queue:done\/3ms/);
  assert.equal(formatShutdownReport(null), '');
  assert.equal(formatShutdownReport({ steps: [] }), '');
});

// 回归：这段 while 以前没有上限，busy 卡住时 chat-service.close() 永远不返回，
// 整个 DSH 退出被它拖住，Windows 判未响应后强杀——正是文件写半截的来源。
test('S9 busy 一直为 true 时 close 仍会在预算内返回', async () => {
  const { ChatService } = await import('../chat-service.mjs');
  const fake = Object.create(ChatService.prototype);
  const calls = [];
  Object.assign(fake, {
    busy: true, starting: null, groupVideos: null, runId: null,
    groupVideoDrain: null, notificationsTask: null, notificationCleanup: null,
    browser: null, inspectorPromise: null,
    stopPolling: () => calls.push('stopPolling'),
  });
  const started = Date.now();
  const report = await ChatService.prototype.close.call(fake, { budget: createShutdownBudget({ totalMs: 300 }) });
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 1000, `close 等了 ${elapsed}ms，超过预算太多`);
  assert.deepEqual(calls, ['stopPolling']);
  assert.ok(report.timedOut.includes('chat.wait-idle'), '等待轮询那一步应被记为超时');
});
