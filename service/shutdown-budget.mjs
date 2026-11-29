// service/shutdown-budget.mjs —— 关闭链路的统一时间预算
//
// 为什么要有这个模块：DSH 退出时会逐个 await 插件的清理动作。浏览器的 CDP 连接一旦掉线、
// 页面卡住，`browser.close()` / `page.evaluate()` 会一直等到传输层超时（几十秒）。宿主等不了
// 这么久：Windows 侧 5 秒就判「未响应」，随后强杀进程，正在写的状态文件停在半截，下次启动
// 就会报文件损坏。实测 2026-11-21 22:36、11-22 16:29/16:45/17:10/17:25、11-23 21:44/22:01
// 每次关 DSH 都留下一条 Application Hang 1002，DSH 自己的 crash log 同时记 renderer killed。
//
// 四条约定，改这个模块前先读：
//   1) 预算只兜「可能卡住的异步清理」，不替同步落盘做决定——persist 必须是同步的、而且先做。
//   2) 超时不抛错。关闭是尽力而为；抛错会让调用方提前跳出，后面的清理反而一件都做不完。
//   3) 总预算耗尽后，后续步骤一律 skipped，不再各自计时，否则串起来又拖出几十秒。
//   4) 兜底计时器一律 unref，别让一个等超时的 timer 把宿主进程多留几秒。

// 3 秒是留给整个插件的总预算。Windows 的「未响应」判定在 5 秒，留 2 秒给宿主自己的收尾。
export const SHUTDOWN_TOTAL_MS = 3000;
// 单步默认上限。单步再长也不会超过剩余总预算（见 step 里的取小）。
export const SHUTDOWN_STEP_MS = 900;

export const SHUTDOWN_BUDGET_EXCEEDED = 'SHUTDOWN_BUDGET_EXCEEDED';

// 步骤结果只有四种，调用方按 outcome 分支，不再从异常里猜：
//   done     正常返回
//   timeout  到预算上限，动作可能仍在后台跑，但不再等它
//   failed   动作自己抛错（与预算无关）
//   skipped  轮到它时总预算已耗尽
export function createShutdownBudget({ totalMs = SHUTDOWN_TOTAL_MS, now = () => Date.now() } = {}) {
  const endsAt = now() + Math.max(0, totalMs);
  const remaining = () => Math.max(0, endsAt - now());
  const steps = [];

  async function step(label, work, limit = SHUTDOWN_STEP_MS) {
    const budget = Math.min(Math.max(0, Number(limit) || 0), remaining());
    if (budget <= 0) {
      steps.push({ label, waitedMs: 0, outcome: 'skipped' });
      return { outcome: 'skipped' };
    }
    const started = now();
    let timer;
    try {
      const value = await Promise.race([
        Promise.resolve().then(work),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(Object.assign(new Error(`${label} 超出关闭预算`), { code: SHUTDOWN_BUDGET_EXCEEDED })), budget);
          timer.unref?.();
        }),
      ]);
      steps.push({ label, waitedMs: now() - started, outcome: 'done' });
      return { outcome: 'done', value };
    } catch (error) {
      const timedOut = error?.code === SHUTDOWN_BUDGET_EXCEEDED;
      steps.push({ label, waitedMs: now() - started, outcome: timedOut ? 'timeout' : 'failed', error: timedOut ? undefined : error });
      return timedOut ? { outcome: 'timeout' } : { outcome: 'failed', error };
    } finally {
      clearTimeout(timer);
    }
  }

  function report() {
    const timedOut = steps.filter(item => item.outcome === 'timeout' || item.outcome === 'skipped').map(item => item.label);
    return { totalMs, remainingMs: remaining(), timedOut, steps: steps.map(item => ({ ...item })) };
  }

  return { totalMs, remaining, step, report, get expired() { return remaining() === 0; } };
}

// 一行摘要进宿主 stderr，便于事后对时间线：超时了哪几步、各等了多久。
export function formatShutdownReport(report) {
  if (!report || !Array.isArray(report.steps) || report.steps.length === 0) return '';
  const detail = report.steps.map(item => `${item.label}:${item.outcome}/${item.waitedMs}ms`).join(', ');
  return `[douyin] 关闭预算 ${report.totalMs}ms，超时 ${report.timedOut.length} 步（${detail}）`;
}

// 宿主没有 Budget 概念、单独调 close 时用这个兜底：最多等 3 秒，绝不无限等。
export async function withShutdownBudget(work, { totalMs = SHUTDOWN_TOTAL_MS, label = 'shutdown' } = {}) {
  const budget = createShutdownBudget({ totalMs });
  const result = await budget.step(label, work, totalMs);
  return { ...result, report: budget.report() };
}
