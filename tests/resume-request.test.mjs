// ============================================================
// 解除暂停不再需要先停止自动回复（2026-11-27）
//
// 现象：23:07 脚本切页把谢太傅 / 阿瓦达啃大瓜 判成身份不一致暂停，
// 而解除暂停原实现要求"先停止自动回复"——用户那边停不掉，于是两处误停一直卡着。
//
// 这里锁三件事：
//   1) 投递文件的一次性语义（取走即删、同会话去重、过夜不执行）；
//   2) 三条路径各自的行为（本进程持有锁 / 锁在别的进程 / 没人在跑），
//      都不能再去调 acquire 抢锁或等 60 秒；
//   3) 身份核对失败先重试，重试通过就不暂停；启动时也不再对暂停会话直接跳过。
// ============================================================
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ChatService } from '../chat-service.mjs';
import {
  requestContactResume, takeContactResumeRequests, resumeRequestFile,
} from '../service/resume-request.mjs';

const HASH = '1c3088f3dfdb9e871085520e69c5ed39a1908f4145b96f88294f3b566138010d';
const CONTACT = {
  id: `conv:${HASH}`,
  name: '谢太傅',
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

const temp = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'resume-request-'));
  fs.writeFileSync(path.join(dir, 'chat-policy.json'), JSON.stringify({ version: 1, enabled: true, allowlist: [CONTACT] }));
  return { dir, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
};

const pausedMark = (extra = {}) => ({
  status: 'paused',
  identityReviewRequired: true,
  reason: '会话身份未通过核对，已单独暂停；请核对后在助手内解除暂停。',
  seen: [], context: [], unanswered: [], ...extra,
});

// 只装配 resumeContact 会碰到的字段：不构造整个服务（那需要浏览器和真页面）。
function fakeService(dir, { running = true, alive = true, pid = process.pid, mark = pausedMark() } = {}) {
  const calls = [];
  const service = {
    stateDir: dir,
    policyFile: path.join(dir, 'chat-policy.json'),
    watermarkFile: path.join(dir, 'chat-watermarks.json'),
    policy: { version: 1, enabled: true, allowlist: [CONTACT] },
    watermarks: { version: 1, contacts: { [CONTACT.id]: mark }, days: {} },
    runId: running ? 'run-1' : null,
    ownershipLost: false,
    acquireCalls: 0,
    releaseCalls: 0,
    persistCalls: 0,
    control: action => action(),
    assertOwned: () => ({}),
    worker: () => (alive ? { runId: service.runId || 'run-other', pid, alive: true, owned: running && pid === process.pid, status: 'running' } : null),
    persist: () => { service.persistCalls += 1; fs.writeFileSync(service.watermarkFile, JSON.stringify(service.watermarks)); },
    clearReplyQualifications: () => {},
    log: (type, value = {}) => calls.push({ type, ...value }),
    state: () => ({ running: true, contacts: [] }),
    acquire: () => { service.acquireCalls += 1; service.runId = 'run-idle'; },
    release: () => { service.releaseCalls += 1; service.runId = null; },
  };
  // 让内部小方法（releasePausedContact / resumePausedContactInPlace）走真实实现，
  // 但 control / worker / persist 仍由上面的假实现接管 —— 不进真浏览器、不碰真页面。
  Object.setPrototypeOf(service, ChatService.prototype);
  return { service, calls };
}

const resume = (service, id = CONTACT.id) => ChatService.prototype.resumeContact.call(service, id);
const applyAll = service => ChatService.prototype.applyContactResumeRequests.call(service);

test('A1 投递文件是真正的"取走即删"，同一个会话连点只排一条', () => {
  const { dir, cleanup } = temp();
  try {
    requestContactResume(dir, CONTACT.id);
    const second = requestContactResume(dir, CONTACT.id);
    assert.equal(second.pending, 1, '同一会话不该排成两条');
    const requests = takeContactResumeRequests(dir);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].recipientId, CONTACT.id);
    assert.equal(fs.existsSync(resumeRequestFile(dir)), false, '取走之后文件必须消失，否则会被执行第二次');
    assert.deepEqual(takeContactResumeRequests(dir), [], '没有文件时返回空数组，不抛错');
  } finally { cleanup(); }
});

test('A2 隔夜的请求不再执行：那时页面状态已不是用户点下去时的样子', () => {
  const { dir, cleanup } = temp();
  try {
    requestContactResume(dir, CONTACT.id, { now: Date.parse('2026-11-26T10:00:00+08:00') });
    const requests = takeContactResumeRequests(dir, { now: Date.parse('2026-11-27T23:00:00+08:00') });
    assert.deepEqual(requests, []);
    assert.equal(fs.existsSync(resumeRequestFile(dir)), false, '过夜的也要清掉，不然每次心跳都白读');
  } finally { cleanup(); }
});

test('A3 文件坏掉按"没有请求"处理，不让半截 JSON 把解除暂停永久卡死', () => {
  const { dir, cleanup } = temp();
  try {
    fs.writeFileSync(resumeRequestFile(dir), '{"version":1,"requests":[{"recip');
    assert.deepEqual(takeContactResumeRequests(dir), []);
    fs.writeFileSync(resumeRequestFile(dir), JSON.stringify({ version: 9, requests: [{ recipientId: CONTACT.id, requestedAt: new Date().toISOString() }] }));
    assert.deepEqual(takeContactResumeRequests(dir), [], '版本对不上一律不执行');
  } finally { cleanup(); }
});

test('A4 本进程持有 worker 锁：直接改内存，不抢锁、不等停止', () => {
  const { dir, cleanup } = temp();
  try {
    const { service, calls } = fakeService(dir);
    service.watermarks.contacts[CONTACT.id].pending = { phase: 'model', incoming: [] };
    const result = resume(service);
    assert.equal(service.acquireCalls, 0, '已经在跑的时候抢锁会把自己挡在门外');
    assert.equal(service.releaseCalls, 0);
    const mark = service.watermarks.contacts[CONTACT.id];
    assert.equal(mark.status, 'ready');
    assert.equal(mark.identityReviewRequired, undefined, '暂停标记必须清掉，否则下一轮又被跳过');
    assert.equal(mark.pending, undefined, '旧的待答按"用户已核对"归档，不再重发');
    assert.equal(service.persistCalls >= 1, true, '改完必须落盘，重启后不能又变回暂停');
    assert.ok(calls.some(item => item.type === 'contact.manually_resolved'));
    assert.ok(result, '仍然返回状态给界面');
    assert.equal(fs.existsSync(resumeRequestFile(dir)), false, '本进程能直接办的事不用绕投递');
  } finally { cleanup(); }
});

test('A5 锁在别的进程：投递请求并明说"不需要停止自动回复"', () => {
  const { dir, cleanup } = temp();
  try {
    const { service, calls } = fakeService(dir, { running: false, alive: true, pid: 999999 });
    const result = resume(service);
    const queued = JSON.parse(fs.readFileSync(resumeRequestFile(dir), 'utf8'));
    assert.equal(queued.requests.length, 1);
    assert.equal(queued.requests[0].recipientId, CONTACT.id);
    assert.equal(result.resumePending, true);
    assert.match(result.message, /不需要停止自动回复/);
    assert.equal(service.acquireCalls, 0, '别人持有锁时抢锁必然失败，不能试');
    assert.ok(calls.some(item => item.type === 'contact.resume_requested'));
  } finally { cleanup(); }
});

test('A6 没人在跑：仍走"拿锁-改-放锁"，但改完立刻释放，不残留运行态', () => {
  const { dir, cleanup } = temp();
  try {
    const { service } = fakeService(dir, { running: false, alive: false });
    resume(service);
    assert.equal(service.acquireCalls, 1);
    assert.equal(service.releaseCalls, 1);
    assert.equal(service.watermarks.contacts[CONTACT.id].status, 'ready');
  } finally { cleanup(); }
});

test('A7 正在发送的会话拒绝解除暂停：那一刻 pending 就是发送凭据', () => {
  const { dir, cleanup } = temp();
  try {
    const { service } = fakeService(dir, { mark: pausedMark({ pending: { phase: 'sending' } }) });
    assert.throws(() => resume(service), /正在发送/);
    assert.equal(service.watermarks.contacts[CONTACT.id].identityReviewRequired, true, '拒绝时不能顺手把标记改了');
  } finally { cleanup(); }
});

test('A8 心跳取走投递的请求并立即执行，取走后文件消失', () => {
  const { dir, cleanup } = temp();
  try {
    const { service, calls } = fakeService(dir);
    requestContactResume(dir, CONTACT.id);
    const applied = applyAll(service);
    assert.equal(applied, 1);
    assert.equal(service.watermarks.contacts[CONTACT.id].status, 'ready');
    assert.equal(service.watermarks.contacts[CONTACT.id].identityReviewRequired, undefined);
    assert.equal(fs.existsSync(resumeRequestFile(dir)), false);
    assert.ok(calls.some(item => item.type === 'contact.manually_resolved'));
    assert.equal(applyAll(service), 0, '没有请求时是空操作');
  } finally { cleanup(); }
});

test('A9 控制锁被占只是"晚一秒"：请求要还回去，不能丢', () => {
  const { dir, cleanup } = temp();
  try {
    const { service } = fakeService(dir);
    service.control = () => { throw Object.assign(new Error('另一个入口正在更新回复锁。'), { code: 'CHAT_CONTROL_BUSY' }); };
    requestContactResume(dir, CONTACT.id);
    assert.equal(applyAll(service), 0);
    const queued = JSON.parse(fs.readFileSync(resumeRequestFile(dir), 'utf8'));
    assert.equal(queued.requests.length, 1, '忙的时候把请求还回去，下一秒心跳再取');
  } finally { cleanup(); }
});

test('A10 源码级回归位：启动时不再跳过身份待核会话，失败先重试三次', () => {
  const source = fs.readFileSync(new URL('../chat-service.mjs', import.meta.url), 'utf8');
  assert.ok(!/if \(old\?\.identityReviewRequired\) \{ verifiedAllowlist\.push\(contact\); continue; \}/.test(source), '启动时直接跳过 = 误停永不自愈');
  assert.match(source, /contact\.identity_self_healed/);
  assert.match(source, /readConversationWithIdentityRetry/);
  const begin = source.slice(source.indexOf('async begin('), source.indexOf('  stop({preservePending'));
  assert.match(begin, /readConversationWithIdentityRetry\(contact, \{ signal \}\)/, '启动基线读取必须走带重试的入口');
});

test('A11 源码级回归位：设置入口的解除暂停不再包一层"先停止"', () => {
  const source = fs.readFileSync(new URL('../friend-interactions.mjs', import.meta.url), 'utf8');
  const start = source.indexOf('async resumeContact(id)');
  const block = source.slice(start, source.indexOf('async resolveUnanswered'));
  assert.ok(start > 0);
  // 注释里可以提 withChatPaused（说明"为什么不再走它"），但不能有真正的调用。
  assert.ok(!/withChatPaused\s*\(/.test(block), '解除暂停不能再借道"停服务-等一下"');
  assert.match(block, /chat\.resumeContact\(id\)/);
});
