// service/reply-gate.mjs —— 回复轮询的独立门控（2026-12-15 第四轮）
//
// 回复轮询只认两件事：
//   1. automation-switches.json 的 reply 总开关；
//   2. chat-policy.json 的 enabled=true（且已有允许名单）。
// 不再要求 friend-interactions-policy.enabled —— 好友互动只负责主动发起/定时
// chat.start，默认关闭；它关闭时回复轮询仍按上述两项配置自动恢复。

import fs from 'node:fs';
import path from 'node:path';
import { isAutomationOn } from '../automation-switches.mjs';

export function readReplyGate(stateDir) {
  const replySwitch = isAutomationOn(stateDir, 'reply');
  let policy = null;
  try { policy = JSON.parse(fs.readFileSync(path.join(stateDir, 'chat-policy.json'), 'utf8')); }
  catch { policy = null; }
  const valid = Boolean(policy && policy.version === 1 && typeof policy.enabled === 'boolean' && Array.isArray(policy.allowlist));
  const policyEnabled = valid && policy.enabled === true && policy.allowlist.length > 0;
  return { replySwitch, policyEnabled, allowlistCount: valid ? policy.allowlist.length : 0, eligible: replySwitch && policyEnabled };
}
