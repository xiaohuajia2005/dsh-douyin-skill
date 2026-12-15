// service/exit-trace.mjs —— 关闭时的退出码取证
//
// 为什么要有这个模块：2026-11-24 11:23 与 11:39 两次关 DSH 都弹「应用无法启动或已意外停止」，
// crash log 里记的是 `dsh desktop host exited with 1`，紧接着 6 秒后 Windows 记 Application Hang 1002。
// 读宿主代码（app.asar 里的 lib/main.js）可知这个 1 只有两种来路：
//   a) 宿主 main() 被 reject：会先往 stderr 打一段错误，再置 exitCode = 1；
//   b) 进程里任何一处把 process.exitCode 置成 1，关闭收尾那句 process.exit() 不带参数，会沿用它。
// 两次的 stderr 加起来只有四行启动日志、没有任何错误文本，所以只可能是 b)。
// 但"谁"在会话期间置上的，静态读代码判断不出来，于是留一条最小轨迹：
// 卸载开始、卸载结束、进程退出三个点各记一行，带上当时的 process.exitCode。
// 下次关闭后看 state/shutdown-trace.log 就能分清两种情况：
//   卸载开始就是 1  → 会话期间被置上的（与插件无关，但可以在卸载时清掉）
//   卸载结束才变 1  → 某个清理动作自己抛错，得继续查那个
//
// 三条约定：
//   1) 写日志整段 try/catch——诊断失败绝不能反过来影响退出。
//   2) 只挂一次 'exit' 监听（插件重载会再次 apply），用 Symbol 标记防重复。
//   3) 文件按大小截断，不许像 chat-events.jsonl 那样只增不减。

import fs from 'node:fs';

export const EXIT_TRACE_FILE = 'shutdown-trace.log';
// 一条轨迹几十字节，64KB 能存上千次关闭；超了就整份重写。
export const EXIT_TRACE_MAX_BYTES = 64 * 1024;

const TRACE_MARK = Symbol.for('dsh-douyin.exit-trace');

// process.exitCode 允许 number，也允许能转成数字的字符串（Node 文档如此）。
export function normalizeExitCode(value) {
  if (typeof value === 'number' && Number.isInteger(value)) return value;
  if (typeof value === 'string' && /^\d+$/.test(value)) return Number(value);
  return undefined;
}

export function formatTraceLine(record = {}) {
  const parts = [record.at ?? '-', record.phase ?? '-'];
  const exitCode = normalizeExitCode(record.exitCode);
  if (exitCode !== undefined) parts.push(`exitCode=${exitCode}`);
  const code = normalizeExitCode(record.code);
  if (code !== undefined) parts.push(`code=${code}`);
  if (record.detail) parts.push(String(record.detail).replace(/\s+/g, ' ').slice(0, 300));
  return parts.join(' ');
}

// 卸载开始时用：返回"早就被置上的非零退出码"，没有就返回 undefined。
// 单独抽成纯函数是为了能单测，也让调用点的意图在代码里一眼看得见。
export function staleExitCode(value) {
  const code = normalizeExitCode(value);
  return code === undefined || code === 0 ? undefined : code;
}

// 2026-12-15 审计：卸载时不要把所有非零 process.exitCode 无条件归零。
// 只在「退出码是本次卸载收尾期间由插件自己的清理步骤置上的」才认作本插件的清理错误并归零；
// 卸载前就存在的非零退出码属于宿主或会话期间其他来源，只记录、不动它。
export function ownCleanupExitCode({ before, after, cleanupFailed = false } = {}) {
  const beforeCode = normalizeExitCode(before);
  const afterCode = normalizeExitCode(after);
  if (cleanupFailed !== true) return undefined;
  if (afterCode === undefined || afterCode === 0) return undefined;
  // 只有卸载前退出码是干净的（未设置或 0）时才归因于本插件的清理失败；
  // 卸载前已经是非零（宿主或会话期间别人设上的）就不动它，避免掩盖真正的错误。
  if (beforeCode !== undefined && beforeCode !== 0) return undefined;
  return afterCode;
}

function writeLine(file, line, maxBytes) {
  try {
    let size = 0;
    try { size = fs.statSync(file).size; } catch { size = 0; }
    if (size > maxBytes) fs.writeFileSync(file, line, 'utf8');
    else fs.appendFileSync(file, line, 'utf8');
  } catch { /* 状态目录只读、磁盘满都不许影响退出 */ }
}

export function createExitTrace({ file, proc = process, clock = () => new Date().toISOString(), maxBytes = EXIT_TRACE_MAX_BYTES } = {}) {
  if (!file) throw new Error('退出轨迹需要一个文件路径。');
  const write = (record) => writeLine(file, `${formatTraceLine({ at: clock(), ...record })}\n`, maxBytes);
  return { write, file };
}

// 挂一次进程退出钩子，返回可重复调用的 handle（插件重载时不会重复挂监听）。
export function installExitTrace(options = {}) {
  const proc = options.proc ?? process;
  const existing = proc[TRACE_MARK];
  if (existing) return existing;
  const trace = createExitTrace({ ...options, proc });
  // 退出那一刻的 code 是 Node 传进来的最终值，exitCode 是当前变量值：两者不一致本身就是线索
  // （例如 code=1 而 exitCode 仍是 0，说明是 process.exit(1) 直接给的）。
  const onExit = (code) => trace.write({ phase: 'process.exit', code, exitCode: proc.exitCode });
  try { proc.once('exit', onExit); } catch { /* 挂不上就只丢一条轨迹 */ }
  const handle = { ...trace, uninstall: () => { try { proc.removeListener('exit', onExit); } catch { /* 退出阶段摘不掉也无所谓 */ } } };
  try { Object.defineProperty(proc, TRACE_MARK, { value: handle, configurable: true }); } catch { /* 冻结的 process 也不影响主流程 */ }
  return handle;
}
