// ============================================================
// 每日问候审计的接线测试
//
// 纯计算在 greet-audit.test.mjs 里已经测过，这里只管一件事：
// 到点真的会跑、真的落盘、真的在日志里留下名字，而且一天只跑一次。
// 用真实临时目录 + 真实 ChatService 方法，不 mock 文件系统 —— 落盘路径写错
// 是这类功能最常见、也最难在纯函数测试里发现的故障。
// ============================================================
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ChatService } from '../chat-service.mjs';

// 字段结构照抄真实 chat-policy.json：validatePolicy 会逐条核对授权来源与身份绑定，
// 少一个字段就整份拒绝，这里不能图省事写个 {identityVerified:true}。
const HASH = '1c3088f3dfdb9e871085520e69c5ed39a1908f4145b96f88294f3b566138010d';
const CONTACT = {
  id: `conv:${HASH}`,
  name: '四文鱼',
  isGroup: false,
  identityVerified: true,
  verifiedAt: '2026-11-08T07:01:46.900Z',
  authorizationKind: 'existing-conversation',
  identityBinding: 'binding:d7e27ea88a7fb192b6c0e29ced077d87835873cc70ad9656d5e27d2718975df2',
  identityVersion: 2,
  identityKind: 'rendered-user',
  identityHash: HASH,
  relationshipStatus: 'unavailable',
};

function tempState({ proactiveState, watermarks, enabled = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'greet-audit-wire-'));
  const write = (name, value) => fs.writeFileSync(path.join(dir, name), JSON.stringify(value, null, 2));
  write('chat-policy.json', { version: 1, enabled, allowlist: [CONTACT] });
  write('proactive-chat.json', { version: 1, enabled: true, perContactPerDay: 1, quietStartHour: 23, quietEndHour: 8, minIdleHours: 2, maxMessages: 2, minGapMinutes: 20 });
  write('proactive-chat-state.json', proactiveState ?? { version: 1, contacts: {} });
  write('friend-interactions-policy.json', { version: 1, enabled: true });
  if (watermarks) write('chat-watermarks.json', watermarks);
  return { dir, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

// 只装配审计方法真正会碰到的字段，不构造整个服务（那需要浏览器）。
function serviceOn(dir) {
  const calls = [];
  const service = {
    stateDir: dir,
    policyFile: path.join(dir, 'chat-policy.json'),
    proactiveFile: path.join(dir, 'proactive-chat.json'),
    proactiveStateFile: path.join(dir, 'proactive-chat-state.json'),
    greetAuditFile: path.join(dir, 'greet-audit.json'),
    watermarkFile: path.join(dir, 'chat-watermarks.json'),
    policy: { version: 1, enabled: true, allowlist: [CONTACT] },
    watermarks: JSON.parse(fs.readFileSync(path.join(dir, 'chat-watermarks.json'), 'utf8')),
    lastGreetAudit: null,
    greetAuditRecord: null,
    lastProactiveCheckAt: Date.now(),
    pollRequested: false,
    log: (type, value = {}) => calls.push({ type, ...value }),
    requestPoll: () => { service.pollRequested = true; return true; },
  };
  return { service, calls };
}

const AT_22 = Date.parse('2026-11-26T22:00:00+08:00');
const DAY = '2026-11-26';
const hoursBefore = hours => new Date(AT_22 - hours * 3_600_000).toISOString();
const run = (service, now) => ChatService.prototype.runGreetAuditIfDue.call(service, { now });

test('W1 22 点前不审计，也不写任何文件', () => {
  const { dir, cleanup } = tempState({ watermarks: { contacts: {} } });
  try {
    const { service, calls } = serviceOn(dir);
    const result = run(service, Date.parse('2026-11-26T21:59:00+08:00'));
    assert.equal(result, null);
    assert.equal(fs.existsSync(path.join(dir, 'greet-audit.json')), false);
    assert.deepEqual(calls, []);
  } finally { cleanup(); }
});

test('W2 22 点审计落盘，并把"谁没联系上"写进日志', () => {
  const { dir, cleanup } = tempState({
    watermarks: { contacts: { [CONTACT.id]: { status: 'ready', context: [{ id: 'm1', sender: 'incoming', text: '吃到嘴里的算自己的', sentAt: hoursBefore(65) }] } } },
  });
  try {
    const { service, calls } = serviceOn(dir);
    const audit = run(service, AT_22);
    assert.equal(audit.day, DAY);
    assert.equal(audit.missed.length, 1);
    assert.equal(audit.missed[0].name, '四文鱼');
    assert.equal(audit.missed[0].code, 'stale-incoming');

    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'greet-audit.json'), 'utf8'));
    assert.equal(saved.day, DAY);
    assert.equal(saved.missed[0].name, '四文鱼', '账要落在本机，不只在内存里');

    assert.equal(calls.filter(item => item.type === 'proactive.audit').length, 1);
    const missed = calls.find(item => item.type === 'proactive.audit_missed');
    assert.ok(missed, '没人联系上时必须单独记一条，不能只混在汇总里');
    assert.match(missed.message, /四文鱼/);
    assert.equal(missed.retryable, 1);
  } finally { cleanup(); }
});

test('W3 有人可补救时立刻请求下一轮问候，并清掉 5 分钟节流', () => {
  const { dir, cleanup } = tempState({
    watermarks: { contacts: { [CONTACT.id]: { status: 'ready', context: [{ id: 'm1', sender: 'outgoing', text: '昨天说的', sentAt: hoursBefore(30) }] } } },
  });
  try {
    const { service } = serviceOn(dir);
    run(service, AT_22);
    assert.equal(service.pollRequested, true, '22 点离静默只剩一小时，不能等下一轮 5 分钟节流');
    assert.equal(service.lastProactiveCheckAt, 0);
  } finally { cleanup(); }
});

test('W4 当天已经审过就不再写第二份账', () => {
  const { dir, cleanup } = tempState({
    watermarks: { contacts: { [CONTACT.id]: { status: 'ready', context: [{ id: 'm1', sender: 'outgoing', text: 'x', sentAt: hoursBefore(30) }] } } },
  });
  try {
    const { service, calls } = serviceOn(dir);
    run(service, AT_22);
    const first = fs.readFileSync(path.join(dir, 'greet-audit.json'), 'utf8');
    calls.length = 0;
    const second = run(service, AT_22 + 60_000);
    assert.equal(second, null);
    assert.equal(fs.readFileSync(path.join(dir, 'greet-audit.json'), 'utf8'), first);
    assert.deepEqual(calls, []);
  } finally { cleanup(); }
});

test('W5 问候总开关关闭时明确记"不审计"，而不是报全员未联系', () => {
  const { dir, cleanup } = tempState({
    watermarks: { contacts: { [CONTACT.id]: { status: 'ready', context: [] } } },
    enabled: false,
  });
  try {
    const { service, calls } = serviceOn(dir);
    const result = run(service, AT_22);
    assert.equal(result, null);
    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'greet-audit.json'), 'utf8'));
    assert.equal(saved.disabled, true);
    assert.equal(saved.missed.length, 0);
    assert.ok(calls.some(item => item.type === 'proactive.audit_disabled'));
  } finally { cleanup(); }
});

test('W6 已过静默起点也照常结算，但标记 quiet 且不再触发补救', () => {
  const { dir, cleanup } = tempState({
    watermarks: { contacts: { [CONTACT.id]: { status: 'ready', context: [{ id: 'm1', sender: 'outgoing', text: 'x', sentAt: hoursBefore(30) }] } } },
  });
  try {
    const { service } = serviceOn(dir);
    const audit = run(service, Date.parse('2026-11-26T23:30:00+08:00'));
    assert.equal(audit.quiet, true);
    assert.equal(audit.missed.length, 1);
    assert.equal(service.pollRequested, false, '静默期不该再催发消息');
  } finally { cleanup(); }
});
