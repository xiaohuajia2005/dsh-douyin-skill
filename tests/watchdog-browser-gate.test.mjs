// 2026-12-25：看门狗后台自动化巡检（每 5 分钟一次、关闭专用浏览器即停）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startWatchdog } from '../watchdog.mjs';

function fixture(browser) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'watchdog-gate-'));
  const stateDir = path.join(root, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, 'proactive-chat.json'), JSON.stringify({ version: 1, enabled: true }));
  if (browser !== undefined) {
    fs.mkdirSync(path.join(root, 'control'), { recursive: true });
    fs.writeFileSync(path.join(root, 'control', 'browser.json'), JSON.stringify(browser));
  }
  return { root, stateDir };
}
const baseOptions = { watch: false, intervalMs: 5 * 60_000, pollMs: 5 * 60_000, initialDelayMs: 600_000 };

test('B1 浏览器关闭（没有 browser.json）时跳过巡检：不写报告、不回调 onReport、日志记 paused', () => {
  const { stateDir } = fixture(undefined);
  const reports = [], logs = [];
  const handle = startWatchdog({ ...baseOptions, stateDir, requireBrowser: true, onReport: r => reports.push(r), logger: (e, p) => logs.push({ e, p }), isPidAlive: () => true });
  try {
    assert.equal(handle.tick(), null);
    assert.equal(reports.length, 0);
    assert.equal(fs.existsSync(path.join(stateDir, 'watchdog', 'watchdog-latest.json')), false);
    assert.ok(logs.some(x => x.e === 'watchdog.paused' && x.p.reason === 'browser-not-running'));
  } finally { handle.stop(); }
});

test('B2 浏览器宿主进程已死（pid 不存活）同样停止巡检', () => {
  const { stateDir } = fixture({ pid: 12345, port: 9227, ready: true });
  const reports = [];
  const handle = startWatchdog({ ...baseOptions, stateDir, requireBrowser: true, onReport: r => reports.push(r), isPidAlive: () => false });
  try {
    assert.equal(handle.tick(), null);
    assert.equal(reports.length, 0);
    assert.equal(fs.existsSync(path.join(stateDir, 'watchdog', 'watchdog-latest.json')), false);
  } finally { handle.stop(); }
});

test('B3 浏览器运行中（ready + pid 存活）才巡检并回调 onReport；stop 后不再回调', () => {
  const { stateDir } = fixture({ pid: 12345, port: 9227, ready: true });
  const reports = [], logs = [];
  const handle = startWatchdog({ ...baseOptions, stateDir, requireBrowser: true, onReport: r => reports.push(r), logger: (e, p) => logs.push({ e, p }), isPidAlive: pid => pid === 12345 });
  try {
    const result = handle.tick();
    assert.ok(result && result.report);
    assert.equal(reports.length, 1);
    assert.equal(fs.existsSync(path.join(stateDir, 'watchdog', 'watchdog-latest.json')), true);
    handle.stop();
    assert.equal(handle.tick(), null);
    assert.equal(reports.length, 1, 'stop 之后不能再触发');
  } finally { handle.stop(); }
});

test('B4 插件装配：watch:false 关闭实时监听，5 分钟周期，requireBrowser:true 门控', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const src = fs.readFileSync(path.join(here, '..', 'dsh-plugin.mjs'), 'utf8');
  assert.match(src, /watchdog\.mjs\?v=3/);
  assert.match(src, /requireBrowser:\s*true/);
  assert.match(src, /watch:\s*false/);
  assert.match(src, /intervalMs:\s*5\s*\*\s*60_000/);
  assert.match(src, /pollMs:\s*5\s*\*\s*60_000/);
  assert.doesNotMatch(src, /startWatchdog\(\{\s*stateDir:\s*wdStateDir,\s*onReport:\s*onWatchdogReport,\s*logger:\s*logWatchdog\s*\}\)/, '不能回到默认的实时监听装配');
});
