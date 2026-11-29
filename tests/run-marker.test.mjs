import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  RUN_MARKER_FILE, parseRunMarker, judgePreviousRun, describeUncleanRun,
  beginRun, finishRun, startupStatus, takeRescanRequest, restoreRescanRequest, recordRescan,
  resetStartupStatus, previousRunWasUnclean,
} from '../service/run-marker.mjs';

// 每个用例一个独立临时目录，放系统临时区：仓库根下的临时文件会被 privacy-guard 扫到。
function tempFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-run-marker-'));
  return { dir, file: path.join(dir, RUN_MARKER_FILE), cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}
const readMarker = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const writeMarker = (file, value) => fs.writeFileSync(file, JSON.stringify(value), 'utf8');

test('M1 parseRunMarker 只认三种状态，其余一律 unreadable', () => {
  assert.equal(parseRunMarker('{"state":"clean"}').state, 'clean');
  assert.equal(parseRunMarker('{"state":"running","pid":42}').pid, 42);
  assert.equal(parseRunMarker('{"state":"unclean"}').state, 'unclean');
  assert.equal(parseRunMarker('').state, 'unreadable', '空文件不能当"干净退出"');
  assert.equal(parseRunMarker('{oops').state, 'unreadable');
  assert.equal(parseRunMarker('[]').state, 'unreadable');
  assert.equal(parseRunMarker('null').state, 'unreadable');
  assert.equal(parseRunMarker('{"state":"done"}').state, 'unreadable', '未知状态不许猜');
  assert.equal(parseRunMarker(undefined).state, 'unreadable');
});

test('M2 parseRunMarker 对脏字段降级而不是拒绝整条记录', () => {
  const parsed = parseRunMarker('{"state":"running","pid":"42","startedAt":7,"reason":{"a":1}}');
  assert.equal(parsed.state, 'running');
  assert.equal(parsed.pid, null, 'pid 必须是正整数，字符串不当数用');
  assert.equal(parsed.startedAt, null);
  assert.equal(parsed.reason, null);
});

test('M3 没有记录 = 首次运行，不算非正常退出', () => {
  const judgement = judgePreviousRun(null, { pid: 1 });
  assert.equal(judgement.unclean, false);
  assert.equal(judgement.code, 'FIRST_RUN');
});

test('M4 clean 记录判为正常收尾', () => {
  const judgement = judgePreviousRun(parseRunMarker('{"state":"clean","startedAt":"2026-11-26T13:00:00.000Z","endedAt":"2026-11-26T14:00:00.000Z"}'), { pid: 9 });
  assert.equal(judgement.unclean, false);
  assert.equal(judgement.previous.ranMinutes, 60);
});

test('M5 running 记录 + 换了进程 = 上次没走到收尾', () => {
  const judgement = judgePreviousRun(parseRunMarker('{"state":"running","pid":1234,"startedAt":"2026-11-26T13:43:06.763Z"}'), { pid: 4321, now: Date.parse('2026-11-26T14:43:52.000Z') });
  assert.equal(judgement.unclean, true);
  assert.equal(judgement.code, 'NOT_CLOSED');
  assert.equal(judgement.previous.pid, 1234);
  assert.equal(judgement.previous.ranMinutes, 61, '13:43:06 → 14:43:52 是 60 分 45 秒，四舍五入成 61');
});

test('M6 running 记录 + 同一 pid = 插件重载，不误判成被杀', () => {
  const judgement = judgePreviousRun(parseRunMarker('{"state":"running","pid":777}'), { pid: 777 });
  assert.equal(judgement.unclean, false);
  assert.equal(judgement.code, 'SAME_PROCESS');
});

test('M7 损坏的记录按非正常退出处理（宁可多扫一轮）', () => {
  const judgement = judgePreviousRun(parseRunMarker('{broken'), { pid: 1 });
  assert.equal(judgement.unclean, true);
  assert.equal(judgement.code, 'MARKER_UNREADABLE');
});

test('M8 describeUncleanRun 只在非正常退出时给出文案', () => {
  assert.equal(describeUncleanRun({ unclean: false }), null);
  const text = describeUncleanRun({ unclean: true, code: 'NOT_CLOSED', message: '上次运行没有走到收尾。', previous: { startedAt: '2026-11-26T13:43:06.763Z', pid: 9, ranMinutes: 60 } });
  assert.equal(text.code, 'NOT_CLOSED');
  assert.match(text.message, /没有正常收尾/);
  assert.match(text.message, /约 60 分钟/);
  assert.equal(text.previousPid, 9);
});

test('M9 describeUncleanRun 对缺失时长与时间不瞎编', () => {
  const text = describeUncleanRun({ unclean: true, code: 'NOT_CLOSED', message: 'x', previous: null });
  assert.match(text.message, /启动时间不明/);
  assert.match(text.message, /时长不明/);
});

test('M10 beginRun 首次启动写 running 标记，且不要求重扫', () => {
  const { file, cleanup } = tempFile();
  try {
    resetStartupStatus();
    const status = beginRun({ file, pid: 100, now: Date.parse('2026-11-26T13:43:06.763Z') });
    assert.equal(status.unclean, false);
    assert.equal(status.code, 'FIRST_RUN');
    assert.equal(status.rescanPending, false);
    const marker = readMarker(file);
    assert.equal(marker.state, 'running');
    assert.equal(marker.pid, 100);
    assert.equal(marker.startedAt, '2026-11-26T13:43:06.763Z');
    assert.equal(marker.previous, null);
  } finally { cleanup(); }
});

test('M11 beginRun 发现上次是 running（另一个 pid）就要求重扫，并留下上次痕迹', () => {
  const { file, cleanup } = tempFile();
  try {
    writeMarker(file, { version: 1, state: 'running', pid: 111, startedAt: '2026-11-26T13:43:06.763Z' });
    resetStartupStatus();
    const status = beginRun({ file, pid: 222, now: Date.parse('2026-11-26T14:43:52.000Z') });
    assert.equal(status.unclean, true);
    assert.equal(status.rescanPending, true);
    assert.equal(status.code, 'NOT_CLOSED');
    assert.equal(previousRunWasUnclean(), true);
    const marker = readMarker(file);
    assert.equal(marker.pid, 222);
    assert.deepEqual(marker.previous, { state: 'running', pid: 111, startedAt: '2026-11-26T13:43:06.763Z' });
  } finally { cleanup(); }
});

test('M12 beginRun 遇到损坏文件不抛错，只按非正常退出降级', () => {
  const { file, cleanup } = tempFile();
  try {
    fs.writeFileSync(file, '{"state":"running","pid":', 'utf8');
    resetStartupStatus();
    const status = beginRun({ file, pid: 1 });
    assert.equal(status.unclean, true);
    assert.equal(status.code, 'MARKER_UNREADABLE');
    assert.equal(readMarker(file).state, 'running', '坏文件被本次启动覆盖掉');
  } finally { cleanup(); }
});

test('M13 标记读写失败也不许让启动失败', () => {
  const { dir, cleanup } = tempFile();
  try {
    resetStartupStatus();
    // file 指向一个已存在的目录：读会 EISDIR（按损坏记录处理），写也必然失败，
    // 但 beginRun 只降级、不抛错——启动失败比"多扫一轮"严重得多。
    const status = beginRun({ file: dir, pid: 1 });
    assert.equal(status.writeFailed, true);
    assert.equal(status.unclean, true, '读不出上次状态只能按非正常退出处理');
    assert.equal(status.code, 'MARKER_UNREADABLE');
  } finally { cleanup(); }
});

test('M14 finishRun 之后下一次启动判为干净', () => {
  const { file, cleanup } = tempFile();
  try {
    resetStartupStatus();
    beginRun({ file, pid: 5, now: Date.parse('2026-11-26T13:00:00.000Z') });
    assert.equal(finishRun({ file, now: Date.parse('2026-11-26T13:10:00.000Z') }), true);
    assert.equal(readMarker(file).state, 'clean');
    assert.equal(readMarker(file).endedAt, '2026-11-26T13:10:00.000Z');
    const next = beginRun({ file, pid: 6, now: Date.parse('2026-11-26T15:00:00.000Z') });
    assert.equal(next.unclean, false);
    assert.equal(next.code, 'CLEAN');
    assert.equal(next.previous.ranMinutes, 10);
  } finally { cleanup(); }
});

test('M15 收尾超时写 unclean：下一次启动要重扫', () => {
  const { file, cleanup } = tempFile();
  try {
    resetStartupStatus();
    beginRun({ file, pid: 5 });
    finishRun({ file, reason: 'teardown-timeout:plugin.controller', clean: false });
    assert.equal(readMarker(file).state, 'unclean');
    assert.match(readMarker(file).reason, /teardown-timeout/);
    const next = beginRun({ file, pid: 6 });
    assert.equal(next.unclean, true, '收尾被放弃说明水位可能只落了一半，必须重扫');
    assert.equal(next.rescanPending, true);
  } finally { cleanup(); }
});

test('M16 重扫请求只发一次', () => {
  const { file, cleanup } = tempFile();
  try {
    writeMarker(file, { state: 'running', pid: 111, startedAt: '2026-11-26T13:43:06.763Z' });
    resetStartupStatus();
    beginRun({ file, pid: 222 });
    assert.equal(takeRescanRequest(), true);
    assert.equal(takeRescanRequest(), false, '同一进程里第二次启动私信服务不再重扫');
  } finally { cleanup(); }
});

test('M17 recordRescan 把重扫结果挂到启动状态上，并补时间', () => {
  const { file, cleanup } = tempFile();
  try {
    writeMarker(file, { state: 'running', pid: 111, startedAt: '2026-11-26T13:43:06.763Z' });
    resetStartupStatus();
    beginRun({ file, pid: 222 });
    const summary = { contacts: 4, findings: 2, uncertain: 1, failed: 0, message: '已重扫 4 个会话' };
    recordRescan(summary);
    assert.deepEqual(startupStatus().rescan, { ...summary, at: startupStatus().rescan.at });
    assert.ok(Number.isFinite(Date.parse(startupStatus().rescan.at)));
    assert.equal(startupStatus().unclean, true, '记录重扫结果不改变退出判定');
    assert.equal(recordRescan(null), startupStatus(), '空值不覆盖已有结果');
  } finally { cleanup(); }
});

test('M18 标记里不带正文：只有状态、进程和时间', () => {
  const { file, cleanup } = tempFile();
  try {
    resetStartupStatus();
    beginRun({ file, pid: 5 });
    const keys = Object.keys(readMarker(file)).sort();
    assert.deepEqual(keys, ['endedAt', 'pid', 'previous', 'reason', 'startedAt', 'state', 'version']);
  } finally { cleanup(); }
});

// 2026-11-28 现场：09:16 重启后服务每分钟 service.deferred（BROWSER_NOT_RUNNING），
// 重扫请求在第一次 begin() 就被取走，startup.rescan 一条都没留下。请求必须是
// "取了但没走完就还回去"，否则这条链路在日常路径（开 DSH 时浏览器还没开）永远为 0 次。
test('M19 启动没走完时可以把重扫请求还回去，下次启动还能再扫', () => {
  const { file, cleanup } = tempFile();
  try {
    writeMarker(file, { state: 'running', pid: 111, startedAt: '2026-11-26T13:43:06.763Z' });
    resetStartupStatus();
    beginRun({ file, pid: 222 });
    assert.equal(takeRescanRequest(), true);
    assert.equal(restoreRescanRequest(), true, '还回去要真的生效');
    assert.equal(startupStatus().rescanPending, true);
    assert.equal(takeRescanRequest(), true, '下一次启动仍然能重扫');
    assert.equal(startupStatus().rescanPending, false, '取走之后就是"已取"，不重复计数');
  } finally { cleanup(); }
});

test('M20 已经报过重扫结果时不再把它变回待扫', () => {
  const { file, cleanup } = tempFile();
  try {
    writeMarker(file, { state: 'running', pid: 111, startedAt: '2026-11-26T13:43:06.763Z' });
    resetStartupStatus();
    beginRun({ file, pid: 222 });
    takeRescanRequest();
    recordRescan({ contacts: 4, findings: 0 });
    restoreRescanRequest();
    assert.equal(startupStatus().rescanPending, true, '还原只动待扫标记，不动已记录的结果');
    assert.equal(startupStatus().rescan.contacts, 4, '已报过的结果不被还原动作清掉');
  } finally { cleanup(); }
});
