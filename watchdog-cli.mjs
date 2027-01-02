#!/usr/bin/env node
// watchdog-cli.mjs —— 大肥鱼会话质量看门狗命令行（只读检查 + 人工复核记录）
// 用法：
//   node watchdog-cli.mjs run [--state-dir <dir>] [--json] [--no-write] [--audit-hour 22]
//   node watchdog-cli.mjs report [--day YYYY-MM-DD] [--html]
//   node watchdog-cli.mjs review --day YYYY-MM-DD --code SELF_ACTION_CLAIM [--message-id msg:...] --verdict confirmed|false-positive|needs-discussion [--note "..."] [--reviewer owner]
//   node watchdog-cli.mjs status
//   node watchdog-cli.mjs alerts [--json]                 查看看门狗上报给 Agent 的活动告警/确认状态
//   node watchdog-cli.mjs ack --id <告警id> [--note "..."] 确认单条；或 ack --all --note "..." 一次确认全部（--by agent|owner）
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { runWatchdog, renderHtml, renderMarkdown, watchdogDir, recordReview, readJsonSafe, WATCHDOG_VERSION } from './watchdog.mjs';
import { listAlerts, ackAlerts } from './watchdog-alerts.mjs';

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      if (Object.prototype.hasOwnProperty.call(out, key)) {
        if (!Array.isArray(out[key])) out[key] = [out[key]];
        out[key].push(true);
      } else if (i + 1 < argv.length && !String(argv[i + 1]).startsWith('--')) out[key] = argv[++i];
      else out[key] = true;
    } else if (a === '-h') out.help = true;
    else out._.push(a);
  }
  return out;
}

async function defaultStateDir() {
  if (process.env.DOUYIN_STATE_DIR) return process.env.DOUYIN_STATE_DIR;
  try { const mod = await import('./runtime-paths.mjs'); const rp = mod.resolveRuntimePaths(); if (rp?.stateDir) return rp.stateDir; } catch { /* 兜底 */ }
  return path.join(os.homedir(), '.dsh', 'douyin-browser', 'state');
}

export async function runCli(argv, { stdout = console.log, stateDirOverride } = {}) {
  const args = parseArgs(argv);
  const command = args._[0] || 'help';
  if (args.help || command === 'help') {
    stdout(`大肥鱼会话质量看门狗 v${WATCHDOG_VERSION}\n\n命令：\n  run      立即跑一遍规则检查并写日报（Markdown + HTML + JSON）\n  report   查看最近一次日报（--day 指定日期，默认最新）\n  review   记录人工复核结论（只追加 watchdog/reviews.jsonl）\n  status   查看最近一次运行摘要\n  alerts   查看看门狗上报给 Agent 的活动告警与确认状态（--json 输出 JSON）\n  ack      确认告警（--id <id> 或 --all，--note \"处理说明\"，--by agent|owner）\n\n选项：--state-dir <dir> 覆盖状态目录；--json 输出 JSON；--audit-hour <0-23> 默认 22`);
    return 0;
  }
  const stateDir = stateDirOverride || (typeof args['state-dir'] === 'string' ? args['state-dir'] : await defaultStateDir());
  const auditHour = Number.isFinite(Number(args['audit-hour'])) ? Number(args['audit-hour']) : 22;
  if (command === 'run') {
    const { report, files } = runWatchdog({ stateDir, auditHour, write: args['no-write'] !== true });
    if (args.json) stdout(JSON.stringify({ report, files }, null, 2));
    else {
      stdout(renderMarkdown(report));
      if (files) stdout(`\n报告已写入：\n- ${files.md}\n- ${files.html}\n- ${files.latestJson}`);
    }
    return report.status === 'critical' ? 2 : report.status === 'warn' ? 1 : 0;
  }
  if (command === 'report') {
    const dir = watchdogDir(stateDir);
    let md = null;
    if (typeof args.day === 'string') {
      const f = path.join(dir, `watchdog-${args.day}.md`);
      if (fs.existsSync(f)) md = fs.readFileSync(f, 'utf8');
    } else {
      const latest = path.join(dir, 'watchdog-latest.md');
      if (fs.existsSync(latest)) md = fs.readFileSync(latest, 'utf8');
    }
    if (!md) { stdout(`还没有该日期的报告（${dir}）。先运行 run。`); return 1; }
    stdout(md);
    const htmlFile = typeof args.day === 'string' ? path.join(dir, `watchdog-${args.day}.html`) : path.join(dir, 'watchdog-latest.html');
    if (args.html) stdout(`\nHTML 报告：${htmlFile}`);
    return 0;
  }
  if (command === 'review') {
    if (typeof args.code !== 'string' || typeof args.verdict !== 'string') { stdout('用法：review --day YYYY-MM-DD --code <CODE> [--message-id msg:...] --verdict confirmed|false-positive|needs-discussion [--note "..."]'); return 1; }
    const record = recordReview({ stateDir, day: args.day, code: args.code, messageId: typeof args['message-id'] === 'string' ? args['message-id'] : '', verdict: args.verdict, note: typeof args.note === 'string' ? args.note : '', reviewer: typeof args.reviewer === 'string' ? args.reviewer : 'owner' });
    stdout(JSON.stringify(record));
    return 0;
  }
  if (command === 'status') {
    const latest = readJsonSafe(path.join(watchdogDir(stateDir), 'watchdog-latest.json'), null);
    if (!latest) { stdout('还没有运行过看门狗。先运行 run。'); return 1; }
    stdout(JSON.stringify({ day: latest.day, generatedAt: latest.generatedAt, status: latest.status, counts: latest.counts, findings: latest.findings?.length || 0 }, null, 2));
    return 0;
  }
  if (command === 'alerts') {
    const summary = listAlerts(stateDir);
    if (args.json) stdout(JSON.stringify(summary, null, 2));
    else {
      stdout(`看门狗 → Agent 告警：活动 ${summary.active.length} 条；近 1 小时已上报 ${summary.hourlySent} 条；最近上报 ${summary.lastNotifiedAt || '无'}；最近错误 ${summary.lastError ? summary.lastError.message : '无'}`);
      for (const a of summary.active) stdout(`- [${a.severity}] ${a.id} ${a.status} ${a.title}（${a.checkId}/${a.code}） 首次 ${a.firstSeenAt} 通知 ${a.notifyCount} 次${a.ackedAt ? ' 已确认 ' + a.ackedAt + '：' + (a.ackNote || '') : ''}`);
    }
    return 0;
  }
  if (command === 'ack') {
    const result = ackAlerts({ stateDir, id: typeof args.id === 'string' ? args.id : null, all: args.all === true, note: typeof args.note === 'string' ? args.note : '', by: typeof args.by === 'string' ? args.by : 'agent' });
    stdout(JSON.stringify(result, null, 2));
    return result.ok ? 0 : 1;
  }
  stdout(`未知命令：${command}（用 help 查看用法）`);
  return 1;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
if (isMain) {
  runCli(process.argv.slice(2)).then((code) => { process.exitCode = code; }).catch((error) => { console.error(error?.stack || String(error)); process.exitCode = 1; });
}
