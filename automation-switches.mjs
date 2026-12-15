// automation-switches.mjs —— 回复/分享/评论/主动问候 四个独立总开关
//
// 2026-12-15 审计：原来只有「好友互动总开关」管着全部自动外发，单个功能想关只能改各自的策略文件，
// 也没有一处能一眼看到四个状态。这里统一收口：四个键各自独立，缺省开启（与旧行为一致），
// 文件损坏按全关处理（宁可少发，不误发）。开关由本机 CLI automation-switch.mjs 或设置页修改。
//
// 注意：策略文件（share-policy / comments-policy / proactive-chat）仍然生效，两者是「并且」关系；
// 本开关只负责「这一整类自动外发是否允许」。

import fs from 'node:fs';
import path from 'node:path';

export const AUTOMATION_SWITCH_FILE = 'automation-switches.json';
export const AUTOMATION_SWITCH_KEYS = Object.freeze(['reply', 'share', 'comment', 'greet']);
export const AUTOMATION_SWITCH_LABELS = Object.freeze({
  reply: '私信自动回复', share: '自主分享', comment: '公开评论', greet: '主动问候',
});
const DEFAULTS = Object.freeze({ version: 1, reply: true, share: true, comment: true, greet: true });

export function readAutomationSwitches(stateDir) {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(stateDir, AUTOMATION_SWITCH_FILE), 'utf8'));
    if (!raw || raw.version !== 1) throw new Error('bad version');
    for (const key of AUTOMATION_SWITCH_KEYS) if (typeof raw[key] !== 'boolean') throw new Error(`bad ${key}`);
    return Object.fromEntries([['version', 1], ...AUTOMATION_SWITCH_KEYS.map((key) => [key, raw[key]])]);
  } catch (error) {
    if (error?.code === 'ENOENT') return { ...DEFAULTS };
    // 文件损坏：全关（fail-closed），交人工核对。
    return Object.fromEntries([['version', 1], ...AUTOMATION_SWITCH_KEYS.map((key) => [key, false])]);
  }
}

export function isAutomationOn(stateDir, key) {
  if (!AUTOMATION_SWITCH_KEYS.includes(key)) return false;
  return readAutomationSwitches(stateDir)[key] === true;
}

export function writeAutomationSwitch(stateDir, key, value, { now = Date.now() } = {}) {
  if (!AUTOMATION_SWITCH_KEYS.includes(key)) throw new Error(`未知的自动外发开关：${key}。`);
  if (typeof value !== 'boolean') throw new Error('开关值必须是 true 或 false。');
  const current = readAutomationSwitches(stateDir);
  const next = { ...current, [key]: value, updatedAt: new Date(now).toISOString() };
  const file = path.join(stateDir, AUTOMATION_SWITCH_FILE);
  fs.mkdirSync(stateDir, { recursive: true });
  const temporary = `${file}.${process.pid}.${now}.tmp`;
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    fs.renameSync(temporary, file);
  } finally {
    try { fs.unlinkSync(temporary); } catch { /* 已改名或未创建 */ }
  }
  return next;
}
