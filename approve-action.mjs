#!/usr/bin/env node
// approve-action.mjs —— 在本机终端签发一次性人工确认令牌
//
// 用法：
//   node approve-action.mjs forward --recipient conv:<64位> [--minutes 10]
//   node approve-action.mjs chat-start [--minutes 10]
//   node approve-action.mjs memory-write [--minutes 10]
//   node approve-action.mjs list
//
// 令牌只保存在本机状态目录（human-approvals.json），10 分钟过期，用一次即废。
// 这个脚本是唯一签发入口：模型手里的工具没有执行本机终端的能力。

import { resolveRuntimePaths } from './runtime-paths.mjs';
import { issueApproval, readApprovals, APPROVAL_KINDS, APPROVAL_TTL_MS } from './service/approval-tokens.mjs';

const args = process.argv.slice(2);
const kind = args[0];
const stateDir = resolveRuntimePaths().stateDir;

const flag = (name) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : undefined;
};

if (!kind || kind === 'help' || kind === '--help') {
  console.log('用法：node approve-action.mjs <kind> [参数]\n可用类型：');
  for (const [key, label] of Object.entries(APPROVAL_KINDS)) console.log(`  ${key}  —— ${label}`);
  console.log('可选参数：--minutes 10（1~60）；forward 需要 --recipient conv:...');
  process.exit(0);
}

if (kind === 'list') {
  const state = readApprovals({ stateDir });
  const now = Date.now();
  const active = state.tokens.filter((item) => !item.usedAt && Date.parse(item.expiresAt) > now);
  if (!active.length) console.log('当前没有未使用的人工确认令牌。');
  for (const item of active) {
    console.log(`${item.id}  ${item.kind}  ${JSON.stringify(item.payload)}  到期 ${item.expiresAt}`);
  }
  process.exit(0);
}

if (!Object.hasOwn(APPROVAL_KINDS, kind)) {
  console.error(`未知的确认类型：${kind}。可用：${Object.keys(APPROVAL_KINDS).join('、')}`);
  process.exit(2);
}

const payload = {};
if (kind === 'forward') {
  const recipientId = flag('recipient');
  if (!recipientId || !/^conv:[a-f0-9]{64}$/.test(recipientId)) {
    console.error('forward 需要 --recipient conv:<64位十六进制>（与目标好友的会话 ID 完全一致）。');
    process.exit(2);
  }
  payload.recipientId = recipientId;
}

const minutes = Number(flag('minutes') ?? 10);
if (!Number.isFinite(minutes) || minutes < 1 || minutes > 60) {
  console.error('--minutes 须在 1 到 60 之间。');
  process.exit(2);
}

const token = issueApproval({ stateDir, kind, payload, ttlMs: Math.round(minutes * 60_000) });
console.log(`已签发一次性确认令牌：${token.id}`);
console.log(`  类型：${kind}（${APPROVAL_KINDS[kind]}）`);
if (Object.keys(payload).length) console.log(`  参数：${JSON.stringify(payload)}`);
console.log(`  到期：${token.expiresAt}（约 ${minutes} 分钟，仅可使用一次）`);
console.log(`  状态目录：${stateDir}`);
