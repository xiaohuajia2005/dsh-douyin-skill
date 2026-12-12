// ============================================================
// 视频摘要的账本与去重（2026-12-12）
//
// 背景：读一条分享视频要抓 10 帧、把其中 3 帧送模型做摘要，但这两个动作
// 此前都不在用量账本里 —— 面板上看不到读视频花了多少，也就没法讨论该不该加配额。
// 同时 12-12 现场同一个 videoId 在 19:24 和 20:08 被完整读了两遍，白烧一次配额和一次摘要调用。
//
// 这组测试锁四件事：
//   V1 摘要调用要记账，标 kind=video，token 以宿主实报为准；
//   V2 宿主没报用量时仍然记一笔"发生过"，但不伪造 token 数；
//   V3 账本读回时认得 kind=video（白名单两处都要改，漏一处记录会被当损坏行丢掉）；
//   V4 同 videoId 24 小时内复用摘要，过期与损坏索引都要降级成"重新读"，不能抛错挡住回复。
// ============================================================
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ChatAgent } from '../chat-agent.mjs';
import { ChatService } from '../chat-service.mjs';
import { UsageLedger } from '../usage-ledger.mjs';

const VIDEO_ID = '7684896061131405172';
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'video-cache-'));
// 单帧走 original 分支，不经 JPEG 解码，所以占位 base64 够用。
const frame = (time = 0) => ({ videoId: VIDEO_ID, mimeType: 'image/jpeg', time, data: 'AAAA' });
const observation = () => ({ messageId: 'm1', sharedWork: { videoId: VIDEO_ID, title: '一条视频', author: '某人' }, frames: [frame()] });

function agentWith(provider, ledger = null) {
  const agent = new ChatAgent({ config: { apiKey: '', baseUrl: '', model: 'deepseek-flash' }, replyProvider: provider });
  if (ledger) agent.usageLedger = ledger;
  return agent;
}

test('V1 视频摘要记入账本，标 kind=video，token 按宿主实报', async () => {
  const ledger = new UsageLedger({ stateDir: tmp() });
  const agent = agentWith(async () => ({ text: '一个女生在展台前拍照，穿着日常连衣裙', usage: { inputTokens: 3500, outputTokens: 120, totalTokens: 3620 } }), ledger);
  const out = await agent.describeSharedVideo({ observation: observation() });
  assert.match(out.text, /展台/);
  const group = ledger.state().groups.find(item => item.kind === 'video');
  assert.ok(group, '账本里没有 video 分组，说明这条用量没记进去');
  assert.equal(group.requests, 1);
  assert.equal(group.totalTokens, 3620);
  assert.equal(group.unknownRequests, 0);
});

test('V2 宿主未报用量时仍记一笔发生过，但不伪造 token 数', async () => {
  const ledger = new UsageLedger({ stateDir: tmp() });
  const agent = agentWith(async () => ({ text: '画面里有个人' }), ledger);
  await agent.describeSharedVideo({ observation: observation() });
  const group = ledger.state().groups.find(item => item.kind === 'video');
  assert.equal(group.requests, 1, '没报用量也要留下发生过的痕迹');
  assert.equal(group.totalTokens, 0, '不能把未知用量当成零消耗，也不能凭空填数');
  assert.equal(group.unknownRequests, 1);
});

test('V3 账本读回时认得 kind=video，不被当成损坏行丢掉', () => {
  const stateDir = tmp();
  const ledger = new UsageLedger({ stateDir });
  ledger.record({ kind: 'video', model: 'deepseek-flash', usage: { totalTokens: 100 } });
  const state = ledger.state();
  assert.equal(state.damagedRecords, 0, 'video 记录被判成损坏行了，白名单漏改一处');
  assert.equal(state.groups.find(item => item.kind === 'video').requests, 1);
});

function service() {
  const stateDir = tmp();
  const svc = Object.create(ChatService.prototype);
  svc.stateDir = stateDir;
  svc.persist = () => {};
  return { svc, stateDir };
}

test('V4 同一作品 24 小时内复用已有摘要', () => {
  const { svc } = service();
  assert.equal(svc.reuseVideoSummary(VIDEO_ID), null, '还没读过就不该有摘要');
  svc.rememberVideoSummary({ videoId: VIDEO_ID, title: 't', author: 'a' }, '一位女生在展台前站着');
  const hit = svc.reuseVideoSummary(VIDEO_ID);
  assert.equal(hit.summary, '一位女生在展台前站着');
  assert.equal(hit.title, 't');
});

test('V5 超过 24 小时的摘要不再复用', () => {
  const { svc, stateDir } = service();
  const old = new Date(Date.now() - 25 * 3600_000).toISOString();
  fs.writeFileSync(path.join(stateDir, 'video-summary-index.json'), JSON.stringify({ version: 1, works: { [VIDEO_ID]: { summary: '很久以前读的', at: old } } }));
  assert.equal(svc.reuseVideoSummary(VIDEO_ID), null);
});

test('V6 不同作品各存各的，编号非法的不写索引', () => {
  const { svc } = service();
  svc.rememberVideoSummary({ videoId: VIDEO_ID, title: 'a', author: '' }, '第一条');
  svc.rememberVideoSummary({ videoId: '7711814264093198026', title: 'b', author: '' }, '第二条');
  assert.equal(svc.reuseVideoSummary(VIDEO_ID).summary, '第一条');
  assert.equal(svc.reuseVideoSummary('7711814264093198026').summary, '第二条');
  assert.equal(svc.reuseVideoSummary('不是视频号'), null);
  svc.rememberVideoSummary({ videoId: '../../etc/passwd' }, '不该写');
  assert.equal(svc.reuseVideoSummary('../../etc/passwd'), null);
});

test('V7 索引损坏时降级为重新读，不抛错挡住回复', () => {
  const { svc, stateDir } = service();
  fs.writeFileSync(path.join(stateDir, 'video-summary-index.json'), '{坏掉的 JSON');
  assert.equal(svc.reuseVideoSummary(VIDEO_ID), null);
  // 写入也要能从坏文件恢复，而不是把整轮回复带崩。
  svc.rememberVideoSummary({ videoId: VIDEO_ID }, '重新记一条');
  assert.equal(svc.reuseVideoSummary(VIDEO_ID).summary, '重新记一条');
});

test('V8 摘要写回消息与上下文，供本轮和后续轮次使用', () => {
  const { svc } = service();
  const message = { id: 'm1', sender: 'incoming', media: { type: 'shared-work' } };
  const mark = { context: [message] };
  const observation = { messageId: 'm1', sharedWork: { videoId: VIDEO_ID } };
  assert.equal(svc.applyVideoSummary(observation, '画面摘要', mark, [message]), true);
  assert.equal(observation.summary, '画面摘要');
  assert.equal(mark.context[0].media.summary, '画面摘要');
  // 消息不在本轮入站里（例如已被撤回）时返回 false，调用方据此不写索引。
  assert.equal(svc.applyVideoSummary({ messageId: 'missing', sharedWork: { videoId: VIDEO_ID } }, 'x', mark, [message]), false);
});
