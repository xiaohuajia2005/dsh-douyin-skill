// ============================================================
// 「标记遗留待处理消息」也不再要求先停止自动回复（2026-11-27）
//
// 原来的实现第一行就是：服务在跑 → 409「请先停止自动回复」。用户停不掉服务，
// 那 26 条 needs-review 就永远清不掉。现在和解除暂停同一套投递机制：
//   本进程持锁 → 直接改内存；锁在别的进程 → 落请求文件由 1 秒心跳执行；
//   没人在跑 → 老路径。
//
// 这里守四条：选择集校验的口径（400/404/409）、投递文件语义、
// 三条路径各自的行为、以及"已提交但未执行"的记录不能还挂在列表里。
// ============================================================
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { ChatService } from '../chat-service.mjs';
import { unansweredItems, unansweredSnapshot, unansweredRecordId } from '../evidence/unanswered-ledger.mjs';
import {
  normalizeUnansweredSelection, inspectUnansweredSelection, settleUnansweredSelection,
} from '../service/unanswered-selection.mjs';
import {
  unansweredRequestFile, requestUnansweredHandled, takeUnansweredRequests, readUnansweredRequests,
} from '../service/unanswered-request.mjs';

// 字段结构照抄真实 chat-policy.json：validatePolicy 会逐条核对身份三元组与绑定，
// 少一个字段、哈希对不上就整份拒绝，接线测试就只会测到"抛错"。
const h = value => createHash('sha256').update(value).digest('hex');
const contactOf = (seed, name) => ({
  id: `conv:${h(seed)}`, name, displayName: name, isGroup: false,
  identityVerified: true, identityBinding: `binding:${h(`${seed}:b`)}`,
  identityVersion: 2, identityKind: 'native-conversation', identityHash: h(seed),
  verifiedAt: '2026-11-20T00:00:00.000Z', authorizationKind: 'manual',
  relationshipStatus: 'unavailable',
});
const CONTACT_A = contactOf('native:xa', '谢太傅');
const CONTACT_B = contactOf('native:awada', '阿瓦达啃大瓜');
const POLICY = { version: 1, enabled: true, allowlist: [CONTACT_A, CONTACT_B] };

const record = (archiveId, extra = {}) => ({ archiveId, phase: 'model', at: '2026-11-22T10:00:00.000Z', incoming: [{ id: `m-${archiveId}`, kind: 'text', text: '在吗' }], ...extra });
const watermarks = () => ({
  version: 1,
  contacts: {
    [CONTACT_A.id]: { status: 'ready', seen: [], context: [], unanswered: [record('a1'), record('a2'), record('done', { handledByUserAt: '2026-11-23T00:00:00.000Z' })] },
    [CONTACT_B.id]: { status: 'ready', seen: [], context: [], unanswered: [record('b1')] },
  },
  days: {},
});
const idOf = (contact, archiveId) => unansweredRecordId(contact.id, record(archiveId));
const snapshotOf = state => unansweredSnapshot(unansweredItems(state, POLICY));

function tempState() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unanswered-request-'));
  fs.writeFileSync(path.join(dir, 'chat-policy.json'), JSON.stringify(POLICY));
  fs.writeFileSync(path.join(dir, 'chat-watermarks.json'), JSON.stringify(watermarks()));
  return { dir, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

// 只装配会碰到的字段；control / worker / persist 由这里接管，其余走真实实现。
function fakeService(dir, { running = true, alive = true, pid = process.pid } = {}) {
  const calls = [];
  const service = {
    stateDir: dir,
    config: {},
    policyFile: path.join(dir, 'chat-policy.json'),
    watermarkFile: path.join(dir, 'chat-watermarks.json'),
    policy: structuredClone(POLICY),
    watermarks: watermarks(),
    runId: running ? 'run-1' : null,
    ownershipLost: false,
    persistCalls: 0, acquireCalls: 0, releaseCalls: 0,
    control: action => action(),
    assertOwned: () => ({}),
    worker: () => (alive ? { runId: 'run-1', pid, alive: true, owned: running && pid === process.pid, status: 'running' } : null),
    persist: () => { service.persistCalls += 1; fs.writeFileSync(service.watermarkFile, JSON.stringify(service.watermarks)); },
    clearReplyQualifications: () => {},
    log: (type, value = {}) => calls.push({ type, ...value }),
    state: () => ({ running: true }),
    acquire: () => { service.acquireCalls += 1; },
    release: () => { service.releaseCalls += 1; },
  };
  Object.setPrototypeOf(service, ChatService.prototype);
  return { service, calls };
}

const mark = (service, input) => ChatService.prototype.markUnansweredHandled.call(service, input);
const applyAll = service => ChatService.prototype.applyUnansweredRequests.call(service);
const list = service => ChatService.prototype.unanswered.call(service);

test('U1 请求形状先卡住：标识不是 64 位散列、重复、批量不带快照都拒', () => {
  assert.throws(() => normalizeUnansweredSelection({ recordIds: [] }), /标识无效/);
  assert.throws(() => normalizeUnansweredSelection({ recordIds: ['abc'] }), /标识无效/);
  assert.throws(() => normalizeUnansweredSelection({ recordIds: ['a'.repeat(64), 'a'.repeat(64)] }), /标识无效/);
  assert.throws(() => normalizeUnansweredSelection({ recordIds: ['a'.repeat(64)], snapshot: 'xyz' }), /快照无效/);
  assert.throws(() => normalizeUnansweredSelection({ recordIds: ['a'.repeat(64), 'b'.repeat(64)] }), /必须核对当前列表快照/);
  assert.deepEqual(normalizeUnansweredSelection({ recordIds: ['a'.repeat(64)] }), { recordIds: ['a'.repeat(64)] });
});

test('U2 投递文件：同批去重、取走即删、过夜不执行、坏文件按空处理', () => {
  const { dir, cleanup } = tempState();
  try {
    const input = { recordIds: [idOf(CONTACT_A, 'a1')], snapshot: 'c'.repeat(64) };
    requestUnansweredHandled(dir, input);
    const again = requestUnansweredHandled(dir, input);
    assert.equal(again.pending, 1, '同一批不该排成两条');
    assert.equal(readUnansweredRequests(dir).length, 1);
    const taken = takeUnansweredRequests(dir);
    assert.deepEqual(taken[0].recordIds, input.recordIds);
    assert.equal(taken[0].snapshot, input.snapshot);
    assert.equal(fs.existsSync(unansweredRequestFile(dir)), false);
    assert.deepEqual(takeUnansweredRequests(dir), []);

    requestUnansweredHandled(dir, input, { now: Date.parse('2026-11-26T10:00:00+08:00') });
    assert.deepEqual(takeUnansweredRequests(dir, { now: Date.parse('2026-11-27T23:00:00+08:00') }), [], '过夜不执行');
  } finally { cleanup(); }
});

test('U3 选择集校验：记录不存在 404、已处理放过、快照不符 409', () => {
  const state = watermarks();
  const view = { policy: POLICY, watermarks: state };
  assert.throws(() => inspectUnansweredSelection(view, { recordIds: ['d'.repeat(64)] }), /不存在或已更新/);
  const doneOnly = inspectUnansweredSelection(view, { recordIds: [idOf(CONTACT_A, 'done')] });
  assert.equal(doneOnly.alreadyHandled, true, '已经处理过的再点一次不该报错');
  assert.throws(() => inspectUnansweredSelection(view, { recordIds: [idOf(CONTACT_A, 'a1')], snapshot: 'e'.repeat(64) }), /列表已变化/);
});

test('U4 已提交但还没执行的记录先从列表里摘掉，快照按同一口径算', () => {
  const state = watermarks();
  const pending = new Set([idOf(CONTACT_A, 'a1')]);
  const visible = unansweredItems(state, POLICY).filter(entry => !pending.has(entry.recordId));
  // 界面拿到的快照是"摘掉 pending 之后"算的，校验必须用 excluded 同一口径，否则永远 409。
  const checked = inspectUnansweredSelection({ policy: POLICY, watermarks: state }, { recordIds: [idOf(CONTACT_A, 'a2')], snapshot: unansweredSnapshot(visible) }, { excluded: pending });
  assert.equal(checked.alreadyHandled, false);
  assert.equal(checked.unresolved.length, 1);
  // 执行方不参与快照比对：投递时已比过，它手里没有当时的列表口径。
  const atRequest = inspectUnansweredSelection({ policy: POLICY, watermarks: state }, { recordIds: [idOf(CONTACT_A, 'a2')], snapshot: 'f'.repeat(64) }, { skipSnapshot: true });
  assert.equal(atRequest.unresolved.length, 1);
});

test('U5 落标记只改这三件事，别的一概不动', () => {
  const state = watermarks();
  const all = unansweredItems(state, POLICY);
  const target = all.filter(entry => entry.recordId === idOf(CONTACT_A, 'a1'));
  const settled = settleUnansweredSelection(target, { at: '2026-11-27T23:30:00.000Z' });
  assert.equal(settled.count, 1);
  assert.deepEqual(settled.contacts, [CONTACT_A.id]);
  const item = target[0].item;
  assert.equal(item.handledByUserAt, '2026-11-27T23:30:00.000Z');
  assert.equal(item.handledMethod, 'mark-handled-no-resend');
  assert.match(item.handledNote, /不补发/);
  assert.equal(item.autoHandled, undefined, '标记已处理不等于"系统已补答"');
});

test('U6 本进程持有锁：直接改内存，不写请求文件、不抢锁', () => {
  const { dir, cleanup } = tempState();
  try {
    const { service, calls } = fakeService(dir);
    const result = mark(service, { recordIds: [idOf(CONTACT_A, 'a1')], snapshot: snapshotOf(watermarks()) });
    assert.equal(result.resolved, 1);
    assert.equal(result.pending, undefined);
    assert.equal(service.acquireCalls, 0);
    assert.ok(service.persistCalls >= 1, '改完必须落盘');
    assert.ok(service.watermarks.contacts[CONTACT_A.id].unanswered[0].handledByUserAt);
    assert.equal(fs.existsSync(unansweredRequestFile(dir)), false, '本进程能直接办的事不用绕投递');
    const logged = calls.find(item => item.type === 'unanswered.marked_handled');
    assert.equal(logged.scope, 'in-process');
    assert.equal(logged.count, 1);
  } finally { cleanup(); }
});

test('U7 锁在别的进程：落请求、返回 pending，列表里立刻摘掉这几条', () => {
  const { dir, cleanup } = tempState();
  try {
    const { service, calls } = fakeService(dir, { running: false, alive: true, pid: 999999 });
    const recordIds = [idOf(CONTACT_A, 'a1')];
    const result = mark(service, { recordIds, snapshot: snapshotOf(watermarks()) });
    assert.equal(result.pending, true);
    assert.equal(result.accepted, 1);
    assert.match(result.message, /不需要停止自动回复/);
    assert.equal(service.acquireCalls, 0, '别人持锁时抢锁必然失败');
    assert.equal(readUnansweredRequests(dir).length, 1);

    const listed = list(service);
    assert.equal(listed.items.some(entry => entry.recordId === recordIds[0]), false, '已提交的不能还挂在待处理列表里');
    assert.equal(listed.count, 2, '剩下的 a2 与 b1 照常列出');
    assert.ok(calls.some(item => item.type === 'unanswered.enqueued'));
  } finally { cleanup(); }
});

test('U8 心跳取走请求并执行，取走后文件消失', () => {
  const { dir, cleanup } = tempState();
  try {
    const { service, calls } = fakeService(dir);
    requestUnansweredHandled(dir, { recordIds: [idOf(CONTACT_A, 'a1')] });
    assert.equal(applyAll(service), 1);
    assert.ok(service.watermarks.contacts[CONTACT_A.id].unanswered[0].handledByUserAt);
    assert.equal(fs.existsSync(unansweredRequestFile(dir)), false);
    const logged = calls.find(item => item.type === 'unanswered.marked_handled');
    assert.equal(logged.scope, 'request');
    assert.equal(applyAll(service), 0, '没有请求时是空操作');
  } finally { cleanup(); }
});

test('U9 投递时快照已过期：当场 409，不落文件、不改标记', () => {
  const { dir, cleanup } = tempState();
  try {
    const { service } = fakeService(dir, { running: false, alive: true, pid: 999999 });
    assert.throws(() => mark(service, { recordIds: [idOf(CONTACT_A, 'a1')], snapshot: '0'.repeat(64) }), /列表已变化/);
    assert.equal(fs.existsSync(unansweredRequestFile(dir)), false);
    assert.equal(service.watermarks.contacts[CONTACT_A.id].unanswered[0].handledByUserAt, undefined);
  } finally { cleanup(); }
});

test('U10 没人在跑：老路径照常生效（control 里重读磁盘）', () => {
  const { dir, cleanup } = tempState();
  try {
    const { service, calls } = fakeService(dir, { running: false, alive: false });
    const result = mark(service, { recordIds: [idOf(CONTACT_A, 'a1')] });
    assert.equal(result.resolved, 1);
    assert.equal(service.acquireCalls, 0);
    const saved = JSON.parse(fs.readFileSync(service.watermarkFile, 'utf8'));
    assert.ok(saved.contacts[CONTACT_A.id].unanswered[0].handledByUserAt, '没人在跑时也要写进磁盘');
    assert.equal(calls.find(item => item.type === 'unanswered.marked_handled').scope, 'idle');
  } finally { cleanup(); }
});

test('U11 源码级回归位：两处"请先停止自动回复"都不在了', () => {
  const service = fs.readFileSync(new URL('../chat-service.mjs', import.meta.url), 'utf8');
  assert.ok(!service.includes('请先停止自动回复，再标记待处理消息'), '停止前置条件必须拔掉');
  assert.ok(!service.includes('请先停止自动回复，再人工解除联系人暂停'), '解除暂停同理');
  const friends = fs.readFileSync(new URL('../friend-interactions.mjs', import.meta.url), 'utf8');
  const start = friends.indexOf('async resolveUnanswered(input)');
  const block = friends.slice(start, friends.indexOf('  queueAutomaticPrepare(error)', start));
  assert.ok(start > 0);
  assert.ok(!/withChatPaused\s*\(/.test(block), '标记已处理不能再借道"停服务-等一下"');
  assert.match(block, /chat\.markUnansweredHandled\(input\)/);
});
