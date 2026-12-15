// ============================================================
// 回复许可（chat-policy.enabled）语义（2026-12-15 第四轮）
//
// 它是用户许可，不是「正在运行」标志：
//   - 正常停止（维护、总开关关闭）不清掉它，重启/恢复后守护才能按配置自动恢复；
//   - 只有显式停止（/chat/stop、模型 chat_stop）才 revoke 成 false，避免守护又拉起来；
//   - 显式开启（enableReply）只写许可，不在这里启动服务。
// ============================================================
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ChatService } from '../chat-service.mjs';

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

function tempPolicy({ enabled = true, allowlist = [CONTACT] } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-consent-'));
  const policyFile = path.join(dir, 'chat-policy.json');
  fs.writeFileSync(policyFile, JSON.stringify({ version: 1, enabled, allowlist, dailyReplyLimit: null }));
  return { dir, policyFile, read: () => JSON.parse(fs.readFileSync(policyFile, 'utf8')), cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

function fakeService({ dir, policyFile }, overrides = {}) {
  const service = {
    stateDir: dir, policyFile, guardFile: path.join(dir, 'chat-control.guard'),
    stopFile: path.join(dir, 'chat-stop.request.json'), lockFile: path.join(dir, 'chat-loop.lock'),
    policy: JSON.parse(fs.readFileSync(policyFile, 'utf8')),
    watermarks: { version: 1, contacts: {}, days: {} },
    runId: null, running: false, busy: false, starting: null, groupVideos: null, abort: null, ownershipLost: false,
    worker: () => ({ owned: true, alive: true, pid: process.pid, status: 'running' }),
    clearReplyQualifications() {},
    acquire() { this.runId = 'test-run'; },
    persist() {},
    stopPolling() {},
    release() { this.runId = null; },
    log() {},
    state() { return { running: false, policy: this.policy }; },
    ...overrides,
  };
  Object.setPrototypeOf(service, ChatService.prototype);
  return service;
}

test('C1 正常停止（总开关关闭/维护）不清掉 chat-policy.enabled，重启后可自动恢复', () => {
  const temp = tempPolicy();
  try {
    const service = fakeService(temp);
    ChatService.prototype.stop.call(service, { reason: 'master-off' });
    assert.equal(temp.read().enabled, true, '停止服务不该等同撤销用户许可');
  } finally { temp.cleanup(); }
});

test('C2 显式停止（/chat/stop 或模型 chat_stop）才把许可 revoke 为 false', () => {
  const temp = tempPolicy();
  try {
    const service = fakeService(temp);
    ChatService.prototype.stop.call(service, { reason: 'user-stop', revoke: true });
    assert.equal(temp.read().enabled, false, '显式停止后守护不应再自动拉起');
  } finally { temp.cleanup(); }
});

test('C3 显式开启只打开回复许可（reply 总开关开 + 有名单）', () => {
  const temp = tempPolicy({ enabled: false });
  try {
    fs.writeFileSync(path.join(temp.dir, 'automation-switches.json'), JSON.stringify({ version: 1, reply: true, share: false, comment: false, greet: false }));
    const service = fakeService(temp, { worker: () => null });
    ChatService.prototype.enableReply.call(service);
    assert.equal(temp.read().enabled, true);
  } finally { temp.cleanup(); }
});

test('C4 reply 总开关关闭或名单为空时，显式开启被拒绝且不改文件', () => {
  const off = tempPolicy({ enabled: false });
  try {
    fs.writeFileSync(path.join(off.dir, 'automation-switches.json'), JSON.stringify({ version: 1, reply: false, share: false, comment: false, greet: false }));
    const service = fakeService(off, { worker: () => null });
    assert.throws(() => ChatService.prototype.enableReply.call(service), /私信自动回复总开关已关闭/);
    assert.equal(off.read().enabled, false);
  } finally { off.cleanup(); }
  const empty = tempPolicy({ enabled: false, allowlist: [] });
  try {
    fs.writeFileSync(path.join(empty.dir, 'automation-switches.json'), JSON.stringify({ version: 1, reply: true, share: false, comment: false, greet: false }));
    const service = fakeService(empty, { worker: () => null });
    assert.throws(() => ChatService.prototype.enableReply.call(service), /白名单/);
    assert.equal(empty.read().enabled, false);
  } finally { empty.cleanup(); }
});

test('C5 configure 保存名单时保留已有许可，不把 enabled 重置为 false', () => {
  const source = fs.readFileSync(new URL('../chat-service.mjs', import.meta.url), 'utf8');
  assert.match(source, /const keepEnabled = Boolean\(prior && prior\.version === 1 && prior\.enabled === true\)/);
  assert.match(source, /const policy = validatePolicy\(\{ version: 1, enabled: keepEnabled, allowlist/);
});
