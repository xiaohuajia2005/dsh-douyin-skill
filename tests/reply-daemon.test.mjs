// ============================================================
// 回复守护：重启/掉线后按本机配置自动恢复轮询（2026-12-15 第四轮）
//
// 只在 reply 总开关开 + chat-policy.enabled 开 + 有许可名单时自动 startChat；
// 不要求 friend-interactions-policy，不创建也不消耗任何人工令牌。
// ============================================================
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ReplyDaemon } from '../reply-daemon.mjs';
import { APPROVAL_FILE, issueApproval, readApprovals } from '../service/approval-tokens.mjs';

const CONTACT = { id: `conv:${'a'.repeat(64)}`, name: '测试好友' };

function world({ reply = true, policyEnabled = true, allowlist = [CONTACT], friendPolicy, contacts = [], pageNotOpen = false } = {}) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reply-daemon-'));
  fs.writeFileSync(path.join(stateDir, 'automation-switches.json'), JSON.stringify({ version: 1, reply, share: false, comment: false, greet: false }));
  fs.writeFileSync(path.join(stateDir, 'chat-policy.json'), JSON.stringify({ version: 1, enabled: policyEnabled, allowlist }));
  if (friendPolicy !== undefined) fs.writeFileSync(path.join(stateDir, 'friend-interactions-policy.json'), JSON.stringify(friendPolicy));
  const chat = {
    running: false,
    policy: { enabled: policyEnabled, allowlist },
    contacts,
    state() { return { policy: { enabled: policyEnabled, allowlist }, contacts: this.contacts, running: this.running, starting: false }; },
    async start({ signal } = {}) {
      if (signal?.aborted) throw new Error('aborted');
      if (pageNotOpen) throw Object.assign(new Error('聊天页尚未打开。'), { code: 'CHAT_PAGE_NOT_OPEN' });
      this.running = true;
      return this.state();
    },
  };
  const calls = { startChat: 0, prepare: 0 };
  const daemon = new ReplyDaemon({
    stateDir,
    getChat: async () => chat,
    modelReady: () => true,
    startChat: async (service, { signal }) => { calls.startChat += 1; return service.start({ signal }); },
    prepareChat: async () => { calls.prepare += 1; },
    intervalMs: 60_000,
  });
  const liveTokens = () => readApprovals({ stateDir }).tokens.filter((item) => !item.usedAt && Date.parse(item.expiresAt) > Date.now());
  return { stateDir, chat, daemon, calls, liveTokens, cleanup: async () => { await daemon.close(); fs.rmSync(stateDir, { recursive: true, force: true }); } };
}

test('D1 好友互动默认关闭（无策略文件）时照常按 reply + chat-policy.enabled 自动恢复', async (t) => {
  const w = world();
  t.after(() => w.cleanup());
  const state = await w.daemon.start();
  assert.equal(w.calls.startChat, 1);
  assert.equal(state.status, 'running');
  assert.equal(fs.existsSync(path.join(w.stateDir, APPROVAL_FILE)), false, '自动恢复不创建人工令牌文件');
});

test('D2 好友互动策略关闭或损坏也不影响回复守护', async (t) => {
  const w = world({ friendPolicy: { version: 1, enabled: false } });
  t.after(() => w.cleanup());
  assert.equal((await w.daemon.start()).status, 'running');
  assert.equal(w.calls.startChat, 1);
});

test('D3 reply 总开关关闭 → off，不启动', async (t) => {
  const w = world({ reply: false });
  t.after(() => w.cleanup());
  const state = await w.daemon.start();
  assert.equal(state.status, 'off');
  assert.equal(w.calls.startChat, 0);
});

test('D4 chat-policy.enabled=false → waiting-policy，不启动', async (t) => {
  const w = world({ policyEnabled: false });
  t.after(() => w.cleanup());
  const state = await w.daemon.start();
  assert.equal(state.status, 'waiting-policy');
  assert.equal(state.lastErrorCode, 'REPLY_POLICY_OFF');
  assert.equal(w.calls.startChat, 0);
});

test('D5 名单为空 → waiting-policy，不启动', async (t) => {
  const w = world({ allowlist: [] });
  t.after(() => w.cleanup());
  const state = await w.daemon.start();
  assert.equal(state.status, 'waiting-policy');
  assert.equal(state.lastErrorCode, 'REPLY_POLICY_OFF');
  assert.equal(w.calls.startChat, 0);
});

test('D6 掉线后自动恢复，不需要重新签发令牌，也不消耗已有令牌', async (t) => {
  const w = world();
  t.after(() => w.cleanup());
  issueApproval({ stateDir: w.stateDir, kind: 'chat-start' });
  assert.equal(w.liveTokens().length, 1);
  await w.daemon.start();
  assert.equal(w.chat.running, true);
  assert.equal(w.liveTokens().length, 1, '第一次自动启动不消耗令牌');
  w.chat.running = false;
  const again = await w.daemon.reconcile();
  assert.equal(w.calls.startChat, 2, '掉线后按配置自动恢复');
  assert.equal(again.status, 'running');
  assert.equal(w.liveTokens().length, 1, '自动恢复不消耗令牌');
});

test('D7 设置维护锁存在时等待，不启动；释放后自动恢复', async (t) => {
  const w = world();
  t.after(() => w.cleanup());
  const guard = path.join(w.stateDir, 'friend-interactions-settings.guard');
  fs.writeFileSync(guard, JSON.stringify({ version: 1, pid: process.pid, token: 'x', startedAt: Date.now() }));
  assert.equal((await w.daemon.start()).status, 'waiting-settings');
  assert.equal(w.calls.startChat, 0);
  fs.unlinkSync(guard);
  assert.equal((await w.daemon.reconcile()).status, 'running');
  assert.equal(w.calls.startChat, 1);
});

test('D8 聊天页未打开：停在等待并排队自动准备一次', async (t) => {
  const w = world({ pageNotOpen: true });
  t.after(() => w.cleanup());
  const state = await w.daemon.start();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(state.status, 'waiting');
  assert.equal(state.lastErrorCode, 'CHAT_PAGE_NOT_OPEN');
  assert.ok(state.nextRetryAt);
  assert.equal(w.calls.prepare, 1, '失败后自动准备回复通道，仍然不涉及人工令牌');
});

test('D9 有未确认发送的会话时停在 waiting-review，不自动重发或重置', async (t) => {
  const w = world({ contacts: [{ id: CONTACT.id, status: 'delivery-uncertain' }] });
  t.after(() => w.cleanup());
  const state = await w.daemon.start();
  assert.equal(state.status, 'waiting-review');
  assert.equal(state.lastErrorCode, 'CHAT_PENDING_REVIEW');
  assert.equal(w.calls.startChat, 0);
});
