// ============================================================
// 定时/自动 chat.start 必须持有一次性人工确认令牌（2026-12-15 第三轮）
//
// 只开 reply + 好友互动总开关，不再等于无令牌自动把私信回复服务拉起来：
// FriendInteractions.apply() 在调用 startChat 之前消费 chat-start 令牌；
// 缺令牌/过期/已用过 → 停在 waiting，不启动、不建基线；开关关闭时不消耗令牌。
// ============================================================
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FriendInteractions } from '../friend-interactions.mjs';
import { APPROVAL_FILE, issueApproval, readApprovals } from '../service/approval-tokens.mjs';

const RECIPIENT = `conv:${'a'.repeat(64)}`;

function world({ reply = true, friendEnabled = true, chatRunning = false } = {}) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-start-token-'));
  fs.writeFileSync(path.join(stateDir, 'automation-switches.json'), JSON.stringify({ version: 1, reply, share: false, comment: false, greet: false }));
  fs.writeFileSync(path.join(stateDir, 'friend-interactions-policy.json'), JSON.stringify({ version: 1, enabled: friendEnabled }));
  const chat = {
    running: chatRunning,
    state() { return { policy: { allowlist: [{ id: RECIPIENT }] }, contacts: [], running: this.running, starting: false }; },
    async start() { this.running = true; },
    async stop() { this.running = false; },
    async configure() {},
  };
  const share = { state: () => ({ enabled: false, paused: false, recoveryRequired: false }), configure: async () => {} };
  const calls = { startChat: 0 };
  const fi = new FriendInteractions({
    stateDir,
    getChat: async () => chat,
    getShare: async () => share,
    modelReady: () => true,
    startChat: async (service) => { calls.startChat += 1; service.running = true; },
    intervalMs: 60_000,
  });
  const liveTokens = () => readApprovals({ stateDir }).tokens.filter((item) => !item.usedAt && Date.parse(item.expiresAt) > Date.now());
  return {
    stateDir, chat, fi, calls, liveTokens,
    cleanup: async () => { await fi.close(); fs.rmSync(stateDir, { recursive: true, force: true }); },
  };
}

test('T1 开了 reply 与好友互动、没有令牌时不自动启动', async (t) => {
  const w = world();
  t.after(() => w.cleanup());
  const state = await w.fi.start();
  assert.equal(w.calls.startChat, 0, '没有 chat-start 令牌就不能自动 chat.start');
  assert.equal(state.status, 'waiting');
  assert.equal(state.replyRunning, false);
  assert.equal(state.lastErrorCode, 'CHAT_START_APPROVAL_REQUIRED');
  assert.match(state.waitReason, /approve-action\.mjs chat-start/);
  assert.equal(fs.existsSync(path.join(w.stateDir, APPROVAL_FILE)), false, '缺令牌时不创建人工令牌文件');
});

test('T2 签发令牌后只消费一次并启动；再次掉线需要新令牌', async (t) => {
  const w = world();
  t.after(() => w.cleanup());
  issueApproval({ stateDir: w.stateDir, kind: 'chat-start' });
  assert.equal(w.liveTokens().length, 1);
  const state = await w.fi.reconcile();
  assert.equal(w.calls.startChat, 1);
  assert.equal(state.status, 'running');
  assert.equal(state.waitReason, '');
  assert.equal(state.lastErrorCode, '');
  assert.equal(w.liveTokens().length, 0, '令牌用后即废');

  w.chat.running = false;
  const again = await w.fi.reconcile();
  assert.equal(w.calls.startChat, 1, '同一个令牌不能再次启动');
  assert.equal(again.status, 'waiting');
  assert.equal(again.lastErrorCode, 'CHAT_START_APPROVAL_REQUIRED');
});

test('T3 过期令牌不放行', async (t) => {
  const w = world();
  t.after(() => w.cleanup());
  issueApproval({ stateDir: w.stateDir, kind: 'chat-start', now: Date.now() - 20_000, ttlMs: 10_000 });
  const state = await w.fi.reconcile();
  assert.equal(w.calls.startChat, 0);
  assert.equal(state.status, 'waiting');
  assert.equal(state.lastErrorCode, 'CHAT_START_APPROVAL_REQUIRED');
});

test('T4 reply 总开关关闭时不启动也不消耗令牌', async (t) => {
  const w = world({ reply: false });
  t.after(() => w.cleanup());
  issueApproval({ stateDir: w.stateDir, kind: 'chat-start' });
  const blocked = await w.fi.reconcile();
  assert.equal(w.calls.startChat, 0);
  assert.equal(blocked.status, 'waiting');
  assert.match(blocked.waitReason, /私信自动回复总开关已关闭/);
  assert.equal(w.liveTokens().length, 1, '开关关闭期间令牌不该被烧掉');

  fs.writeFileSync(path.join(w.stateDir, 'automation-switches.json'), JSON.stringify({ version: 1, reply: true, share: false, comment: false, greet: false }));
  const started = await w.fi.reconcile();
  assert.equal(w.calls.startChat, 1);
  assert.equal(started.status, 'running');
  assert.equal(w.liveTokens().length, 0);
});

test('T5 好友互动总开关关闭时不启动也不消耗令牌', async (t) => {
  const w = world({ friendEnabled: false });
  t.after(() => w.cleanup());
  issueApproval({ stateDir: w.stateDir, kind: 'chat-start' });
  const state = await w.fi.reconcile();
  assert.equal(w.calls.startChat, 0);
  assert.equal(state.status, 'disabled');
  assert.equal(w.liveTokens().length, 1);
});

test('T6 服务已在运行时不会顺手消耗令牌', async (t) => {
  const w = world({ chatRunning: true });
  t.after(() => w.cleanup());
  issueApproval({ stateDir: w.stateDir, kind: 'chat-start' });
  const state = await w.fi.reconcile();
  assert.equal(w.calls.startChat, 0);
  assert.equal(state.status, 'running');
  assert.equal(w.liveTokens().length, 1);
});
