#!/usr/bin/env node
// ============================================================
// 归档过期待答（一次性维护脚本）
//
//   node archive-stale-backlog.mjs            # 归档超过一天的开放待答
//   node archive-stale-backlog.mjs --days 7   # 自定义窗口
//   node archive-stale-backlog.mjs --dry-run  # 只看会动哪些，不写盘
//
// 必须在自动回复停止时运行：水位文件是运行中进程的内存镜像，边跑边改会被覆盖。
// 落盘前先备份原文件，被归档的记录原样写进同一份归档文件，随时可以查。
// ============================================================
import fs from 'node:fs';
import path from 'node:path';
import { resolveRuntimePaths } from './runtime-paths.mjs';
import { archiveStaleBacklog, describeArchive, STALE_BACKLOG_DEFAULT_DAYS } from './service/backlog-archive.mjs';

const args = process.argv.slice(2);
const flag = name => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : undefined;
};
const dryRun = args.includes('--dry-run');
const days = Number(flag('days') ?? STALE_BACKLOG_DEFAULT_DAYS);

const stateDir = resolveRuntimePaths().stateDir;
const watermarkFile = path.join(stateDir, 'chat-watermarks.json');
if (!fs.existsSync(watermarkFile)) {
  console.error(`找不到水位文件：${watermarkFile}`);
  process.exit(1);
}

// 运行中不能改：那一秒进程内存里的旧副本一保存就把改动盖回去。
const lockFile = path.join(stateDir, 'chat-loop.lock');
if (fs.existsSync(lockFile)) {
  let worker = null;
  try { worker = JSON.parse(fs.readFileSync(lockFile, 'utf8')); } catch { /* 坏锁按没人在跑处理。 */ }
  const alive = Number.isInteger(worker?.pid) && (() => { try { process.kill(worker.pid, 0); return true; } catch { return false; } })();
  if (alive) {
    console.error(`自动回复正在运行（pid ${worker.pid}）。先停止它再运行本脚本，否则改动会被内存里的副本覆盖。`);
    process.exit(2);
  }
}

const watermarks = JSON.parse(fs.readFileSync(watermarkFile, 'utf8'));
const before = JSON.stringify(watermarks, null, 2);
const result = archiveStaleBacklog(watermarks, { now: Date.now(), days });

console.log(describeArchive(result));
if (!result.summary.length) process.exit(0);
if (dryRun) {
  console.log('（--dry-run：没有写盘）');
  process.exit(0);
}

const stamp = new Date(result.archivedAt).toISOString().replace(/[:.]/g, '-');
const archiveDir = path.join(stateDir, 'backlog-archive');
fs.mkdirSync(archiveDir, { recursive: true });
const archivePath = path.join(archiveDir, `stale-${stamp}.json`);
const backupPath = path.join(archiveDir, `watermarks-before-${stamp}.json`);
fs.writeFileSync(backupPath, before, 'utf8');
fs.writeFileSync(archivePath, JSON.stringify(result, null, 2), 'utf8');

// 原子替换：中途失败宁可保持原文件，也不要留下半个水位。
const tmp = `${watermarkFile}.tmp-${process.pid}`;
fs.writeFileSync(tmp, JSON.stringify(watermarks, null, 2), 'utf8');
fs.renameSync(tmp, watermarkFile);

console.log(`已写回水位：${watermarkFile}`);
console.log(`归档明细：${archivePath}`);
console.log(`改动前备份：${backupPath}`);
