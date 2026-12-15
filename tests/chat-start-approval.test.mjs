// ============================================================
// 日常自动运营不消耗人工令牌（2026-12-15 第四轮）
//
// 第三轮把定时 chat.start 也套上了 chat-start 令牌；第四轮改成：
//   - 令牌只拦模型可调用的高危动作（douyin_forward_video、douyin_chat_start、
//     通用 memory-write、修改策略/白名单、跨收件人写入）；
//   - 好友互动（主动发起/定时 chat.start）默认关闭，只按自己的开关运行，不查令牌；
//   - 回复轮询由 ReplyDaemon 按 reply 总开关 + chat-policy.enabled 自动恢复。
// 这里锁行为：好友互动默认关、开了也不烧令牌；模型工具仍需令牌。
// ============================================================
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FriendInteractions } from '../friend-interactions.mjs';
import { APPROVAL_FILE, issueApproval, readApprovals } from '../service/approval-tokens.mjs';

const RECIPIENT = `conv:${'a'.repeat(64)}`;

function world({ reply = true, friendEnabled = true, chatRunning = false, writePolicy = true } = {}) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-start-token-'));
  fs.writeFileSync(path.join(stateDir, 'automation-switches.json'), JSON.stringify({ version: 1, reply, share: false, comment: false, greet: false }));
  if (writePolicy) fs.writeFileSync(path.join(stateDir, 'friend-interactions-policy.json'), JSON.stringify({ version: 1, enabled: friendEnabled }));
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

test('T1 好友互动默认关闭：没写过策略文件也不启动、不创建令牌文件', async (t) => {
  const w = world({ writePolicy: false });
  t.after(() => w.cleanup());
  const state = await w.fi.start();
  assert.equal(w.fi.policy().enabled, false, '缺省必须是关闭');
  assert.equal(w.calls.startChat, 0);
  assert.equal(state.status, 'disabled');
  assert.equal(fs.existsSync(path.join(w.stateDir, APPROVAL_FILE)), false);
});

test('T2 好友互动开启后定时 chat.start 属于日常自动运营：不消耗也不需要令牌', async (t) => {
  const w = world();
  t.after(() => w.cleanup());
  issueApproval({ stateDir: w.stateDir, kind: 'chat-start' });
  assert.equal(w.liveTokens().length, 1, '夹具前提：有一枚无关的待用令牌');
  const state = await w.fi.reconcile();
  assert.equal(w.calls.startChat, 1, '有开关和策略就按配置启动');
  assert.equal(state.status, 'running');
  assert.equal(w.liveTokens().length, 1, '自动运营不该烧掉人工令牌');
});

test('T3 reply 总开关关闭时不启动', async (t) => {
  const w = world({ reply: false });
  t.after(() => w.cleanup());
  const blocked = await w.fi.reconcile();
  assert.equal(w.calls.startChat, 0);
  assert.equal(blocked.status, 'waiting');
  assert.match(blocked.waitReason, /私信自动回复总开关已关闭/);
});

test('T4 关闭好友互动不会再去停掉正在运行的私信回复', async (t) => {
  const w = world({ chatRunning: true });
  t.after(() => w.cleanup());
  let stopped = 0;
  w.chat.stop = async () => { stopped += 1; w.chat.running = false; };
  await w.fi.configure({ enabled: false }, { explicit: true });
  const state = await w.fi.reconcile();
  assert.equal(state.status, 'disabled');
  assert.equal(stopped, 0, '好友互动与回复轮询已拆开，不再是回复的总开关');
  assert.equal(w.chat.running, true);
});

test('T5 服务已在运行时不会重复启动', async (t) => {
  const w = world({ chatRunning: true });
  t.after(() => w.cleanup());
  const state = await w.fi.reconcile();
  assert.equal(w.calls.startChat, 0);
  assert.equal(state.status, 'running');
});

test('T6 模型可调用的高危入口仍然由 core 的人工令牌把守，且没有硬传 humanAuthorized', () => {
  const source = fs.readFileSync(new URL('../core.mjs', import.meta.url), 'utf8');
  const chatStart = source.slice(source.indexOf("if(name==='douyin_chat_start')"), source.indexOf("if(name==='douyin_chat_stop')"));
  assert.match(chatStart, /consumeApproval\(\{ stateDir: this\.limits\(\)\.stateDir, kind: 'chat-start' \}\)/, 'douyin_chat_start 必须消费 chat-start 令牌');
  assert.match(chatStart, /return chat\.start\(\{signal\}\)/, 'chat_start 走普通启动入口，不传 humanAuthorized');
  assert.ok(!/humanAuthorized/.test(chatStart), 'chat_start 不能硬传 humanAuthorized:true');

  const forward = source.slice(source.indexOf("if(name==='douyin_forward_video')"), source.indexOf("if (name==='douyin_recall')"));
  assert.match(forward, /consumeApproval\([^\n]*kind: 'forward'[\s\S]*forward\(args,\{signal,humanAuthorized:true\}\)/, '转发必须先消费令牌再传 humanAuthorized');

  const remember = source.slice(source.indexOf("if (name==='douyin_remember')"), source.indexOf("if(name==='douyin_video_limits_status')"));
  assert.match(remember, /kind: 'memory-write'/, '通用 memory-write 仍需令牌');
});

test('T7 模型工具清单里没有修改策略/白名单的入口，chat-service 不依赖好友互动总开关', () => {
  const tools = fs.readFileSync(new URL('../tool-definitions.mjs', import.meta.url), 'utf8');
  assert.ok(!/name:\s*'douyin_(?:chat_)?(?:configure|policy|allowlist|whitelist)/.test(tools), '策略与白名单只能由本机设置页或 CLI 修改');
  const service = fs.readFileSync(new URL('../chat-service.mjs', import.meta.url), 'utf8');
  assert.ok(!service.includes('readFriendInteractionsEnabled'), '回复服务不再读取好友互动总开关');
  assert.ok(!service.includes('friend-interactions-policy.json'), '回复服务不再以好友互动策略文件为门控');
  const friends = fs.readFileSync(new URL('../friend-interactions.mjs', import.meta.url), 'utf8');
  assert.ok(!friends.includes('consumeApproval'), '好友互动的定时 chat.start 不再消费人工令牌');
  assert.match(friends, /const defaults = \(\) => \(\{ version: 1, enabled: false \}\);/, '好友互动默认关闭');
});
