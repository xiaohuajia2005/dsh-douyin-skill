// ============================================================
// service/run-marker.mjs —— 上一次运行到底有没有走到收尾
//
// 为什么要有这个文件：2026-11-26 22:43 关 DSH，系统日志记的是
// `Application Hang 1002 · DeepSeek Harness.exe 停止与 Windows 交互并已关闭`，
// 也就是说进程没走完自己的关闭流程就被 Windows 判「未响应」结束了。
// 那种情况下插件的卸载（teardown）根本不会执行——`shutdown-trace.log` 里
// 只有 plugin.apply、没有 teardown.start 就是证据。
//
// 后果不是崩溃，而是"安静地少做一半"：
//   · 水位（chat-watermarks.json）停在死之前那一刻，之后到达的消息没进 seen；
//   · 正在发送的那条停在 inflight，没人把它改成"发送未确认"；
//   · 面板上看起来一切正常，用户只知道"刚才关过 DSH"。
//
// 这里只做一件事：启动时把"上一次没善终"这件事本身记准，
// 后面（重扫、自检报告、日志）都靠这份判定说话。
//
// 三条约定：
//   1) 文件写失败、内容损坏都不许让插件启动失败——判定降级为"不确定"。
//   2) 损坏的标记文件按"非正常退出"处理：宁可多扫一轮，也别假装干净。
//   3) 同一个进程内重复 apply（插件重载）不算非正常退出。
// ============================================================

import fs from 'node:fs';
import path from 'node:path';

export const RUN_MARKER_FILE = 'run-marker.json';
export const RUN_MARKER_VERSION = 1;

const STATES = new Set(['running', 'clean', 'unclean']);

function parseTime(value) {
  if (value === null || value === undefined || value === '') return null;
  const at = Date.parse(value);
  return Number.isFinite(at) ? at : null;
}

// 解析标记文件内容。坏内容不抛错，返回 { state: 'unreadable' } 让上层按非正常退出处理。
export function parseRunMarker(text) {
  if (typeof text !== 'string' || text.trim() === '') return { state: 'unreadable', reason: 'empty' };
  let value;
  try { value = JSON.parse(text); } catch { return { state: 'unreadable', reason: 'invalid-json' }; }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { state: 'unreadable', reason: 'not-an-object' };
  if (!STATES.has(value.state)) return { state: 'unreadable', reason: 'unknown-state' };
  const pid = Number.isSafeInteger(value.pid) && value.pid > 0 ? value.pid : null;
  return {
    state: value.state,
    version: Number.isSafeInteger(value.version) ? value.version : null,
    pid,
    startedAt: typeof value.startedAt === 'string' ? value.startedAt : null,
    endedAt: typeof value.endedAt === 'string' ? value.endedAt : null,
    reason: typeof value.reason === 'string' ? value.reason.slice(0, 200) : null,
  };
}

// 判定上一次运行。pid 相同的 running 只可能是"同一进程里插件被重载"，不算被杀。
export function judgePreviousRun(marker, { pid, now } = {}) {
  const at = Number.isFinite(now) ? now : Date.now();
  if (!marker) return { unclean: false, code: 'FIRST_RUN', message: '没有上次运行记录。', previous: null };
  const previous = {
    state: marker.state,
    startedAt: marker.startedAt ?? null,
    endedAt: marker.endedAt ?? null,
    pid: marker.pid ?? null,
    ranMinutes: (() => {
      const from = parseTime(marker.startedAt), to = parseTime(marker.endedAt) ?? (marker.state === 'running' ? at : null);
      if (from === null || to === null || to < from) return null;
      return Math.round((to - from) / 60_000);
    })(),
  };
  if (marker.state === 'unreadable') return { unclean: true, code: 'MARKER_UNREADABLE', message: '上次运行记录损坏，按非正常退出处理。', previous };
  if (marker.state === 'clean') return { unclean: false, code: 'CLEAN', message: '上次是正常收尾退出。', previous };
  if (marker.state === 'unclean') return { unclean: true, code: 'MARKED_UNCLEAN', message: '上次被标记为未正常退出。', previous };
  if (marker.pid !== null && marker.pid === pid) return { unclean: false, code: 'SAME_PROCESS', message: '同一进程内的插件重载，不按非正常退出处理。', previous };
  return { unclean: true, code: 'NOT_CLOSED', message: `上次运行（进程 ${marker.pid ?? '未知'}）没有走到收尾就结束了。`, previous };
}

// 一条非正常退出的完整说明，给日志和自检报告共用。
export function describeUncleanRun(judgement) {
  if (!judgement?.unclean) return null;
  const { previous } = judgement;
  const ran = previous?.ranMinutes;
  const ranText = ran === null || ran === undefined ? '时长不明' : ran < 1 ? '不足 1 分钟' : `约 ${ran} 分钟`;
  const started = previous?.startedAt ? `启动于 ${previous.startedAt}` : '启动时间不明';
  return {
    code: judgement.code,
    message: `上次运行没有正常收尾（${started}，运行${ranText}）：${judgement.message}`,
    previousStartedAt: previous?.startedAt ?? null,
    previousPid: previous?.pid ?? null,
    previousRanMinutes: ran ?? null,
  };
}

function writeMarker(file, value) {
  const body = `${JSON.stringify({ version: RUN_MARKER_VERSION, ...value }, null, 2)}\n`;
  const temp = `${file}.tmp`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // 先写临时文件再改名：中途被杀不会留下半截 JSON（半截 JSON 会被判成 unreadable）。
  fs.writeFileSync(temp, body, { mode: 0o600 });
  fs.renameSync(temp, file);
}

// 进程内共享的启动状态：apply() 写，chat-service/diagnostics 读。
// 放进程内而不是文件里，是因为"本次启动发生过什么"是进程事实，不该落盘。
// 用 const 容器而不是模块级 let：L2 纪律要求新层零模块级可变绑定（见 tests/layer-hygiene）。
const SLOT = { current: { unclean: false, code: 'NOT_STARTED', message: '', previous: null, rescan: null, rescanPending: false, at: null } };
const EMPTY = { unclean: false, code: 'NOT_STARTED', message: '', previous: null, rescan: null, rescanPending: false, at: null };

export function startupStatus() { return SLOT.current; }

// 重扫请求只发一次：私信服务可能晚于插件启动很久才由用户打开，
// 那时再报一遍"上次被强杀"就没意义了（水位早被新基线覆盖）。
export function takeRescanRequest() {
  if (!SLOT.current.rescanPending) return false;
  SLOT.current = { ...SLOT.current, rescanPending: false };
  return true;
}

// 把已经取走的重扫请求放回去。用在"取了请求但启动没走完"的分支上：
// 最常见的场景是打开 DSH 时专用浏览器还没开，begin() 在 listContacts 就抛
// BROWSER_NOT_RUNNING，水位一个字节都没写——差额还在，请求不该被吞掉。
// （2026-11-28 实测：09:16 重启后服务每分钟 service.deferred，重扫请求在第一次
//  就消耗掉了，startup.rescan 一条也没有。重扫本就是为了强杀后那一轮，吞掉等于没做。）
export function restoreRescanRequest() {
  if (SLOT.current.rescanPending) return false;
  SLOT.current = { ...SLOT.current, rescanPending: true };
  return true;
}

// 重扫结果由 chat-service 在基线核对后写回，自检报告再读出来。
export function recordRescan(summary) {
  if (!summary || typeof summary !== 'object') return SLOT.current;
  SLOT.current = { ...SLOT.current, rescan: { ...summary, at: summary.at ?? new Date().toISOString() } };
  return SLOT.current;
}

export function previousRunWasUnclean() { return SLOT.current.unclean === true; }

// 重置进程内状态：只在测试里用，正式流程没有调用点。
export function resetStartupStatus() { SLOT.current = { ...EMPTY }; }

// 启动时调用：读上次的标记、判定、然后把标记改成"本次正在运行"。
// 任何一步失败都只降级、不抛错——启动失败比"少扫一轮"严重得多。
export function beginRun({ file, pid = process.pid, now = Date.now(), version = null } = {}) {
  if (!file) throw new Error('运行标记需要一个文件路径。');
  let marker = null;
  let readFailed = false;
  try { marker = parseRunMarker(fs.readFileSync(file, 'utf8')); }
  catch (error) {
    if (error?.code !== 'ENOENT') readFailed = true;
    marker = error?.code === 'ENOENT' ? null : { state: 'unreadable', reason: 'read-failed' };
  }
  const judgement = judgePreviousRun(marker, { pid, now });
  const startedAt = new Date(now).toISOString();
  let writeFailed = false;
  try {
    writeMarker(file, {
      state: 'running',
      pid,
      startedAt,
      endedAt: null,
      reason: null,
      previous: marker ? { state: marker.state, pid: marker.pid ?? null, startedAt: marker.startedAt ?? null } : null,
    });
  } catch { writeFailed = true; }
  SLOT.current = {
    unclean: judgement.unclean,
    code: judgement.code,
    message: judgement.message,
    previous: judgement.previous,
    rescan: null,
    rescanPending: judgement.unclean,
    at: startedAt,
    readFailed,
    writeFailed,
  };
  return SLOT.current;
}

// 收尾时调用：把标记改成 clean。强杀不会走到这里，这正是判定的依据。
// 收尾自己超时的情况写 unclean：那意味着有步骤被放弃了，水位可能只落了一半，
// 下一次启动该重扫一轮才对。
export function finishRun({ file, now = Date.now(), reason = 'teardown', clean = true } = {}) {
  if (!file) return false;
  try {
    writeMarker(file, { state: clean ? 'clean' : 'unclean', pid: process.pid, startedAt: SLOT.current.at ?? null, endedAt: new Date(now).toISOString(), reason });
    return true;
  } catch { return false; }
}
