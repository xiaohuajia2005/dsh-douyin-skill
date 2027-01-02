// tests/automation-switches.test.mjs —— 四个独立总开关 + 自主分享硬上限（2026-12-15 审计）
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  AUTOMATION_SWITCH_FILE, AUTOMATION_SWITCH_KEYS,
  readAutomationSwitches, isAutomationOn, writeAutomationSwitch,
} from '../automation-switches.mjs';
import { AutonomousShare, inQuietHours, shanghaiHour } from '../autonomous-share.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'automation-switches-'));
const RECIPIENT = `conv:${'a'.repeat(64)}`;
// 账本里的 day 必须跟着夹具的 now 走，不能取真实当天日期，否则过了 12-15 测试就会错位。
const shanghaiDay = (at) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(at));

function shareFixture(now = Date.now(), { policy = {}, ledger = null, switches = null } = {}) {
  const stateDir = tmp();
  fs.writeFileSync(path.join(stateDir, 'share-policy.json'), JSON.stringify({ version: 1, enabled: true, dailyLimit: 3, recipientCooldownHours: 24, quietStartHour: 23, quietEndHour: 8, ...policy }));
  if (ledger) fs.writeFileSync(path.join(stateDir, 'share-ledger.json'), JSON.stringify(ledger));
  if (switches) fs.writeFileSync(path.join(stateDir, AUTOMATION_SWITCH_FILE), JSON.stringify({ version: 1, reply: true, share: true, comment: true, greet: true, ...switches }));
  const share = new AutonomousShare({
    personaMemory: { snapshot: () => ({}) },
    videoLimits: { state: () => ({ allowed: true }) },
    stateDir, source: 'dsh', now: () => now, send: () => {},
  });
  return { stateDir, share };
}
// 构造一个不处于安静时段的起止小时。
function quietFreeWindow(now) {
  const hour = shanghaiHour(now);
  return { quietStartHour: (hour + 2) % 24, quietEndHour: (hour + 3) % 24 };
}

test('S1 开关文件缺失时四个都默认开启；损坏时四个全关（fail-closed）', () => {
  const stateDir = tmp();
  assert.deepEqual(readAutomationSwitches(stateDir), { version: 1, reply: true, share: true, comment: true, greet: true });
  fs.writeFileSync(path.join(stateDir, AUTOMATION_SWITCH_FILE), '{broken', 'utf8');
  const broken = readAutomationSwitches(stateDir);
  for (const key of AUTOMATION_SWITCH_KEYS) assert.equal(broken[key], false, `${key} 损坏时应为关`);
  assert.equal(isAutomationOn(stateDir, 'reply'), false);
  assert.equal(isAutomationOn(stateDir, 'not-a-key'), false);
});

test('S2 开关彼此独立：关掉分享不影响回复与问候', () => {
  const stateDir = tmp();
  writeAutomationSwitch(stateDir, 'share', false);
  writeAutomationSwitch(stateDir, 'greet', false);
  assert.equal(isAutomationOn(stateDir, 'share'), false);
  assert.equal(isAutomationOn(stateDir, 'greet'), false);
  assert.equal(isAutomationOn(stateDir, 'reply'), true);
  assert.equal(isAutomationOn(stateDir, 'comment'), true);
  writeAutomationSwitch(stateDir, 'share', true);
  assert.equal(isAutomationOn(stateDir, 'share'), true);
  const saved = JSON.parse(fs.readFileSync(path.join(stateDir, AUTOMATION_SWITCH_FILE), 'utf8'));
  assert.equal(typeof saved.updatedAt, 'string');
  assert.throws(() => writeAutomationSwitch(stateDir, 'share', 'yes'), /必须是 true 或 false/);
  assert.throws(() => writeAutomationSwitch(stateDir, 'nope', true), /未知的自动外发开关/);
});

test('S3 分享总开关关闭时，allowed 在任何发送前直接拒绝', () => {
  const now = Date.parse('2026-12-15T06:00:00Z'); // 上海 14:00
  const { share } = shareFixture(now, { switches: { share: false }, ...quietFreeWindow(now) });
  assert.throws(() => share.allowed({ recipientId: RECIPIENT }), /自主分享总开关已关闭/);
});

test('S4 安静时段拒绝自主分享（含跨午夜 23:00–08:00）', () => {
  const now = Date.parse('2026-12-15T15:30:00Z'); // 上海 23:30
  const { share } = shareFixture(now, { policy: { quietStartHour: 23, quietEndHour: 8 }, switches: null });
  assert.throws(() => share.allowed({ recipientId: RECIPIENT }), /安静时段/);
  assert.equal(inQuietHours(23, 23, 8), true);
  assert.equal(inQuietHours(7, 23, 8), true);
  assert.equal(inQuietHours(8, 23, 8), false);
  assert.equal(inQuietHours(14, 23, 8), false);
  assert.equal(inQuietHours(null, 23, 8), true, '读不到时间按安静处理');
  assert.equal(inQuietHours(14, 8, 8), false, '起止相同表示不设安静时段');
});

test('S5 每日分享上限用尽后拒绝新的分享，即使操作本身已预留也不放宽', () => {
  const now = Date.parse('2026-12-15T06:00:00Z');
  const date = shanghaiDay(now);
  const base = { videoId: '123456', evidenceId: `video:${'b'.repeat(64)}`, recipientId: RECIPIENT, day: date, source: 'dsh', pid: 1, status: 'confirmed', startedAt: new Date(now - 3_600_000).toISOString() };
  const ledger = { version: 1, days: { [date]: 1 }, operations: [{ ...base, operationId: 'old-1' }] };
  const { share } = shareFixture(now, { policy: { dailyLimit: 1, ...quietFreeWindow(now) }, ledger });
  assert.throws(() => share.allowed({ recipientId: RECIPIENT }), /上限（1 次）已用完/);
  // 换一个收件人也不行：上限是全局每日次数。
  assert.throws(() => share.allowed({ recipientId: `conv:${'c'.repeat(64)}` }), /上限（1 次）已用完/);
});

test('S6 同一收件人在冷却期内不重复分享，超过冷却期才放行到下一步校验', () => {
  const now = Date.parse('2026-12-15T06:00:00Z');
  const date = shanghaiDay(now);
  const recent = { operationId: 'old-1', videoId: '123456', evidenceId: `video:${'b'.repeat(64)}`, recipientId: RECIPIENT, day: date, source: 'dsh', pid: 1, status: 'confirmed', startedAt: new Date(now - 2 * 3_600_000).toISOString() };
  const ledger = { version: 1, days: { [date]: 1 }, operations: [recent] };
  const within = shareFixture(now, { policy: { dailyLimit: 5, recipientCooldownHours: 24, ...quietFreeWindow(now) }, ledger });
  assert.throws(() => within.share.allowed({ recipientId: RECIPIENT }), /冷却期/);
  // 对另一位好友不触发冷却，能走到后面的收件人/证据校验（证明拒绝原因确实是冷却，而不是别的）。
  const other = `conv:${'c'.repeat(64)}`;
  assert.throws(() => within.share.allowed({ recipientId: other }), (error) => !/冷却期/.test(error.message) && !/总开关|安静时段|上限/.test(error.message));
  const expired = { version: 1, days: { [date]: 1 }, operations: [{ ...recent, startedAt: new Date(now - 25 * 3_600_000).toISOString() }] };
  const after = shareFixture(now, { policy: { dailyLimit: 5, recipientCooldownHours: 24, ...quietFreeWindow(now) }, ledger: expired });
  assert.throws(() => after.share.allowed({ recipientId: RECIPIENT }), (error) => !/冷却期/.test(error.message));
});

test('S7 旧配置没有 dailyLimit / 冷却 / 安静字段时按安全默认值补齐（3 次、24 小时、23–8 点）', () => {
  const now = Date.parse('2026-12-15T06:00:00Z');
  const stateDir = tmp();
  fs.writeFileSync(path.join(stateDir, 'share-policy.json'), JSON.stringify({ version: 1, enabled: true }));
  const share = new AutonomousShare({ personaMemory: { snapshot: () => ({}) }, videoLimits: { state: () => ({ allowed: true }) }, stateDir, source: 'dsh', now: () => now, send: () => {} });
  const state = share.state();
  assert.equal(state.dailyLimit, 3);
  assert.equal(state.recipientCooldownHours, 24);
  assert.equal(state.quiet.startHour, 23);
  assert.equal(state.quiet.endHour, 8);
  assert.equal(state.daily.remaining, 3);
});
