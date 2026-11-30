import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { armSwitchInput, SWITCH_CONTROL_CHANGED } from '../core.mjs';
import { AutonomousWatch, isRecoverable } from '../autonomous-watch.mjs';

// 2026-11-30 21:31 的实战故障：自主观看跑到第 3 分钟就结束了，错误是
// 「page.evaluate: Error: 换片控件已变化，未安装输入核对。」
// 那不是抖音改选择器，是滑片过渡瞬间「Playwright 数到 1 个箭头、页面内数到 0/2」的 DOM 竞态；
// 真正致命的是错误分级——页面内抛出的普通 Error 没有 recoverable 标记，
// 于是绕过所有重试预算，直接把整场观看判成 failed。
// 这组从两头钉住：装守卫处短重试 + 换片调用处降级。

const watchSource = readFileSync(new URL('../autonomous-watch.mjs', import.meta.url), 'utf8');
const coreSource = readFileSync(new URL('../core.mjs', import.meta.url), 'utf8');

// 真实异常是 Playwright 包过的，文案前面带 page.evaluate: Error: 前缀。
const raceError = () => new Error(`page.evaluate: Error: ${SWITCH_CONTROL_CHANGED}`);

test('S1 过渡瞬间装守卫失败会短重试，控件回来后照常点击', async () => {
  let arms = 0;
  const sleeps = [];
  const result = await armSwitchInput({
    arm: async () => { if (++arms === 1) throw raceError(); },
    stillUnique: async () => true,
    sleep: async ms => { sleeps.push(ms); },
  });
  assert.deepEqual({ armed: result.armed, attempts: result.attempts, reason: result.reason }, { armed: true, attempts: 2, reason: null });
  assert.equal(arms, 2, '第一次失败后应再装一次');
  assert.deepEqual(sleeps, [100], '重试前要等一个短间隔，而不是立刻重读');
});

test('S2 连续三次对不上就不再盲点，交回「没换成」而不是抛异常', async () => {
  let arms = 0;
  const sleeps = [];
  const result = await armSwitchInput({
    arm: async () => { arms++; throw raceError(); },
    stillUnique: async () => true,
    sleep: async ms => { sleeps.push(ms); },
  });
  assert.equal(result.armed, false);
  assert.equal(result.reason, 'switch-control-changed');
  assert.equal(result.attempts, 3, '默认 3 次：1 次尝试 + 2 次重试');
  assert.equal(arms, 3);
  assert.deepEqual(sleeps, [100, 100]);
  assert.ok(result.error, '原始异常要留给换片诊断，不能丢');
});

test('S3 箭头已不是唯一可见控件时立刻放弃，不空等', async () => {
  let arms = 0;
  const sleeps = [];
  const result = await armSwitchInput({
    arm: async () => { arms++; throw raceError(); },
    stillUnique: async () => false,
    sleep: async ms => { sleeps.push(ms); },
  });
  assert.deepEqual({ armed: result.armed, attempts: result.attempts, reason: result.reason }, { armed: false, attempts: 1, reason: 'switch-control-changed' });
  assert.equal(arms, 1, '控件都被换掉了，再装也是白装');
  assert.deepEqual(sleeps, []);
});

test('S4 不是竞态的异常原样交回，不被误判成换片失败', async () => {
  const boom = new Error('Target page, context or browser has been closed');
  let arms = 0;
  const result = await armSwitchInput({ arm: async () => { arms++; throw boom; }, stillUnique: async () => true, sleep: async () => {} });
  assert.equal(result.armed, false);
  assert.equal(result.reason, 'switch-control-arm-failed', '浏览器没了不能被当成「过渡竞态」');
  assert.equal(result.error, boom);
  assert.equal(arms, 1, '只有竞态才重试');
});

test('S5 用户停止后不再重试，取消原因原样抛出', async () => {
  const controller = new AbortController();
  controller.abort(new Error('用户停止自主观看。'));
  await assert.rejects(
    armSwitchInput({ signal: controller.signal, arm: async () => { throw raceError(); } }),
    /用户停止自主观看/,
  );
});

const subject = overrides => ({ abort: { signal: { aborted: false } }, ...overrides });

test('S6 换片控制器抛异常只作废这一条，不再终止整场观看', async () => {
  const error = await AutonomousWatch.prototype.executeSwitch
    .call(subject({ async execute() { throw raceError(); } }), 'douyin_next', '7400000000000000001')
    .then(() => null, reason => reason);
  assert.ok(error, '仍应抛出一个错误交给主循环');
  assert.equal(isRecoverable(error), true, '必须可跳过，否则会重演 11-30 的整场终止');
  assert.equal(error.code, 'switch-controller-exception');
  assert.match(error.message, /跳过这一条/);
});

test('S7 轮次上限、运行锁、用户停止都不会被降级成可跳过', async () => {
  for (const fatal of [
    Object.assign(new Error('今天的观看模型请求次数已用完。'), { watchStatus: 'limited' }),
    Object.assign(new Error('自主观看锁已改变。'), { watchStatus: 'failed' }),
  ]) {
    const error = await AutonomousWatch.prototype.executeSwitch
      .call(subject({ async execute() { throw fatal; } }), 'douyin_next')
      .then(() => null, reason => reason);
    assert.equal(error, fatal, `${fatal.watchStatus} 必须原样上抛`);
    assert.equal(isRecoverable(error), false);
  }
  const stopped = new Error('用户停止自主观看。');
  const error = await AutonomousWatch.prototype.executeSwitch
    .call({ abort: { signal: { aborted: true } }, async execute() { throw stopped; } }, 'douyin_next')
    .then(() => null, reason => reason);
  assert.equal(error, stopped, '已取消的运行不能被当成可跳过继续跑');
});

test('S8 三处换片都走统一降级入口，主循环不再裸调 douyin_next', () => {
  assert.equal([...watchSource.matchAll(/await this\.execute\('douyin_next'/g)].length, 0, '换片不能再绕过降级入口');
  assert.equal([...watchSource.matchAll(/await this\.executeSwitch\('douyin_next'/g)].length, 3, '主循环、直播跳过、排除词三处都要降级');
});

test('S9 装守卫失败降级成 changed:false，且页面内守卫本身不放宽', () => {
  assert.match(coreSource, /if\(!armed\.armed\)return denied\(before,armed\.reason\);/, '失败必须返回 changed:false，而不是抛到控制器之外');
  assert.match(coreSource, /stillUnique:switchSelector\?/, '告败前仍要核对箭头是否还是唯一可见控件');
  assert.ok(coreSource.includes(SWITCH_CONTROL_CHANGED), '页面内守卫的报错文案必须与常量一致，否则重试永远不会触发');
  assert.ok(coreSource.includes(`throw new Error('${SWITCH_CONTROL_CHANGED}')`), '守卫本身不能放宽：控件对不上时依旧拒绝盲点');
});

// 降级不能降过头：换片里也会跑额度/时段检查（switchVideo → checkVideoLimits），
// 那条错误是普通 Error，如果没有标记就会被当成「这条换不动」而继续跑，改写真正的原因。
test('S10 时段或额度拦截不会被换片降级吞掉', async () => {
  const limited = Object.assign(new Error('当前不在允许的刷视频时间内，请在本机设置开始一轮。'), { limitBlocked: true, watchStatus: 'limited' });
  const error = await AutonomousWatch.prototype.executeSwitch
    .call(subject({ async execute() { throw limited; } }), 'douyin_next', '7400000000000000001')
    .then(() => null, reason => reason);
  assert.equal(error, limited, '「时间到了」不能被改写成「这条换不动」');
  assert.equal(isRecoverable(error), false);
  assert.ok(coreSource.includes("{ limitBlocked: true, watchStatus: 'limited' }"), 'checkVideoLimits 必须同时打降级豁免与 limited 终态标记，否则额度拦截会被降级或记成 failed');
});
