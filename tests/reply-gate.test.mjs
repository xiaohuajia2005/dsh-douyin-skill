// ============================================================
// 回复轮询的独立门控（2026-12-15 第四轮）
//
// 开 reply 只需 automation-switches.reply + chat-policy.enabled（且已有许可名单），
// 不再要求 friend-interactions-policy.enabled。
// ============================================================
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readReplyGate } from '../service/reply-gate.mjs';

const CONTACT = { id: `conv:${'a'.repeat(64)}`, name: '测试好友' };
const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'reply-gate-'));
const write = (target, name, value) => fs.writeFileSync(path.join(target, name), JSON.stringify(value));

test('G1 reply 总开关开 + chat-policy.enabled 开 + 有名单 → 可自动恢复', () => {
  const target = dir();
  try {
    write(target, 'automation-switches.json', { version: 1, reply: true, share: false, comment: false, greet: false });
    write(target, 'chat-policy.json', { version: 1, enabled: true, allowlist: [CONTACT] });
    assert.deepEqual(readReplyGate(target), { replySwitch: true, policyEnabled: true, allowlistCount: 1, eligible: true });
  } finally { fs.rmSync(target, { recursive: true, force: true }); }
});

test('G2 reply 总开关关闭 → 不可恢复', () => {
  const target = dir();
  try {
    write(target, 'automation-switches.json', { version: 1, reply: false, share: false, comment: false, greet: false });
    write(target, 'chat-policy.json', { version: 1, enabled: true, allowlist: [CONTACT] });
    assert.equal(readReplyGate(target).eligible, false);
    assert.equal(readReplyGate(target).replySwitch, false);
  } finally { fs.rmSync(target, { recursive: true, force: true }); }
});

test('G3 chat-policy.enabled=false → 不可恢复', () => {
  const target = dir();
  try {
    write(target, 'automation-switches.json', { version: 1, reply: true, share: false, comment: false, greet: false });
    write(target, 'chat-policy.json', { version: 1, enabled: false, allowlist: [CONTACT] });
    const gate = readReplyGate(target);
    assert.equal(gate.eligible, false);
    assert.equal(gate.policyEnabled, false);
    assert.equal(gate.allowlistCount, 1);
  } finally { fs.rmSync(target, { recursive: true, force: true }); }
});

test('G4 名单为空或策略文件损坏 → 不可恢复', () => {
  const target = dir();
  try {
    write(target, 'automation-switches.json', { version: 1, reply: true, share: false, comment: false, greet: false });
    write(target, 'chat-policy.json', { version: 1, enabled: true, allowlist: [] });
    assert.equal(readReplyGate(target).eligible, false);
    fs.writeFileSync(path.join(target, 'chat-policy.json'), '{"version":1,');
    const broken = readReplyGate(target);
    assert.equal(broken.eligible, false);
    assert.equal(broken.allowlistCount, 0);
  } finally { fs.rmSync(target, { recursive: true, force: true }); }
});

test('G5 不读取 friend-interactions-policy：文件缺失、关闭或损坏都不影响回复门控', () => {
  const target = dir();
  try {
    write(target, 'automation-switches.json', { version: 1, reply: true, share: false, comment: false, greet: false });
    write(target, 'chat-policy.json', { version: 1, enabled: true, allowlist: [CONTACT] });
    assert.equal(readReplyGate(target).eligible, true, '文件缺失时照常可恢复');
    write(target, 'friend-interactions-policy.json', { version: 1, enabled: false });
    assert.equal(readReplyGate(target).eligible, true, '好友互动关闭不影响回复');
    fs.writeFileSync(path.join(target, 'friend-interactions-policy.json'), 'not json');
    assert.equal(readReplyGate(target).eligible, true, '好友互动策略损坏也不影响回复门控');
  } finally { fs.rmSync(target, { recursive: true, force: true }); }
});
