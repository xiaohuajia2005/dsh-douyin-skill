#!/usr/bin/env node
// migrate-state.mjs —— 查看/执行/回滚「运行状态目录迁移」
//
// 用法（建议先停 DSH，或直接用 --apply 在下次启动前做）：
//   node migrate-state.mjs              只读预览（默认，不写任何文件）
//   node migrate-state.mjs --apply      执行原子迁移并写 runtime-location.json
//   node migrate-state.mjs --status     查看当前配置与目录情况
//   node migrate-state.mjs --rollback   删除位置记录，回到插件目录下的旧 state（旧目录保留）

import fs from 'node:fs';
import path from 'node:path';
import {
  ensureRelocatedState, readLocation, locationFileOf, legacyStateDirOf, defaultTargetStateDir, RELOCATION_MARKER,
} from './service/state-relocation.mjs';

const args = process.argv.slice(2);
const has = (name) => args.includes(`--${name}`);
const home = process.env.USERPROFILE || process.env.HOME || '';
const locationFile = locationFileOf({ home });
const legacy = legacyStateDirOf({});
const target = defaultTargetStateDir({ home });
const configured = readLocation(locationFile);

const describe = (dir) => {
  if (!fs.existsSync(dir)) return '（不存在）';
  let count = 0, bytes = 0;
  const walk = (d) => { for (const entry of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, entry.name); if (entry.isDirectory()) walk(p); else { count += 1; bytes += fs.statSync(p).size; } } };
  try { walk(dir); } catch { /* 只读预览，读不了就少说 */ }
  return `${count} 个文件，${(bytes / 1024 / 1024).toFixed(1)} MB${fs.existsSync(path.join(dir, RELOCATION_MARKER)) ? '（已迁移）' : ''}`;
};

if (has('status')) {
  console.log(`位置记录：${locationFile}`);
  console.log(`  内容：${configured ? JSON.stringify(configured) : '（不存在）'}`);
  console.log(`旧目录（插件内）：${legacy}  ${describe(legacy)}`);
  console.log(`目标目录：${target}  ${describe(target)}`);
  process.exit(0);
}

if (has('rollback')) {
  if (fs.existsSync(locationFile)) {
    const backup = `${locationFile}.bak-${Date.now()}`;
    fs.renameSync(locationFile, backup);
    console.log(`已把位置记录改名为：${backup}`);
    console.log('下次启动将回到插件目录下的旧 state；旧目录从未被修改。');
  } else {
    console.log('当前没有位置记录，已经在用默认目录。');
  }
  process.exit(0);
}

if (!has('apply')) {
  console.log('【预览】不会写任何文件');
  console.log(`  位置记录：${locationFile}${configured ? '（已配置）' : '（未配置）'}`);
  if (configured) console.log(`  当前 stateDir：${configured.stateDir}`);
  console.log(`  旧目录：${legacy}  ${describe(legacy)}`);
  console.log(`  目标：  ${target}  ${describe(target)}`);
  console.log('加 --apply 执行迁移；--rollback 撤销位置记录。');
  process.exit(0);
}

const result = ensureRelocatedState({ home });
console.log(JSON.stringify(result, null, 2));
if (result.status === 'failed') process.exit(1);
