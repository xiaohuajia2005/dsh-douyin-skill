#!/usr/bin/env node
// automation-switch.mjs —— 本机 CLI：查看/切换 回复/分享/评论/主动问候 四个独立总开关
//
// 用法：
//   node automation-switch.mjs                    # 查看当前四个开关
//   node automation-switch.mjs off                # 四个全部关闭（止损）
//   node automation-switch.mjs on share           # 只打开自主分享
//   node automation-switch.mjs off comment        # 只关闭公开评论
//   node automation-switch.mjs status
//
// 开关文件：<stateDir>/automation-switches.json（stateDir 由 runtime-paths 解析）
// 开关只表示「这一类自动外发是否允许」；各策略文件自身还有 enabled 与硬上限，两者是「并且」关系。

import { resolveRuntimePaths } from './runtime-paths.mjs';
import {
  AUTOMATION_SWITCH_KEYS, AUTOMATION_SWITCH_LABELS,
  readAutomationSwitches, writeAutomationSwitch,
} from './automation-switches.mjs';

const args = process.argv.slice(2);
const stateDir = resolveRuntimePaths().stateDir;

function usage() {
  console.error('用法：node automation-switch.mjs [status | on <key> | off <key> | off | on]');
  console.error(`key 可选：${AUTOMATION_SWITCH_KEYS.map(key => `${key}(${AUTOMATION_SWITCH_LABELS[key]})`).join('、')}`);
  process.exitCode = 2;
}

function show() {
  const switches = readAutomationSwitches(stateDir);
  const lines = AUTOMATION_SWITCH_KEYS.map(key => `  ${key.padEnd(8)} ${switches[key] ? '开' : '关'}  ${AUTOMATION_SWITCH_LABELS[key]}`);
  console.log(`自动外发总开关（${stateDir}）：\n${lines.join('\n')}`);
}

const [action, key] = args;
if (!action || action === 'status') {
  show();
} else if (action === 'off' && !key) {
  for (const item of AUTOMATION_SWITCH_KEYS) writeAutomationSwitch(stateDir, item, false);
  show();
} else if (action === 'on' && !key) {
  for (const item of AUTOMATION_SWITCH_KEYS) writeAutomationSwitch(stateDir, item, true);
  show();
} else if ((action === 'on' || action === 'off') && key) {
  if (!AUTOMATION_SWITCH_KEYS.includes(key)) usage();
  else {
    writeAutomationSwitch(stateDir, key, action === 'on');
    show();
  }
} else {
  usage();
}
