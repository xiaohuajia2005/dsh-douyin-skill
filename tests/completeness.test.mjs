import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ChatAgent } from '../chat-agent.mjs';
import {
  COMPLETENESS_WAIT_MS, hasJudgeableText, buildCompletenessInput, parseCompletenessDecision, completenessWaitState,
} from '../chat/completeness.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const config = { apiKey: 'test-key', baseUrl: 'http://127.0.0.1:9', model: 'test-model' };
const msg = (id, text, extra = {}) => ({ id, sender: 'incoming', text, eligibleForReply: true, arrivalClassification: 'new-tail', ...extra });

test('parse: 标准 JSON 与 markdown 包裹都能解析', () => {
  assert.deepEqual(parseCompletenessDecision('{"incomplete":true,"confidence":0.8,"reason":"停在逗号后"}'),
    { incomplete: true, complete: false, confidence: 0.8, reason: '停在逗号后' });
  const fenced = parseCompletenessDecision('```json\n{"incomplete":false,"confidence":0.9,"reason":"完整"}\n```');
  assert.equal(fenced.incomplete, false);
  assert.equal(fenced.complete, true);
});

test('parse: 兼容 complete 字段；缺失或非法时返回 null', () => {
  assert.equal(parseCompletenessDecision('{"complete":false}').incomplete, true);
  assert.equal(parseCompletenessDecision('not json'), null);
  assert.equal(parseCompletenessDecision('{"foo":1}'), null);
  assert.equal(parseCompletenessDecision(''), null);
  assert.equal(parseCompletenessDecision(null), null);
});

test('parse: confidence 被夹在 0..1，缺省允许', () => {
  assert.equal(parseCompletenessDecision('{"incomplete":true,"confidence":5}').confidence, 1);
  assert.equal(parseCompletenessDecision('{"incomplete":true,"confidence":-2}').confidence, 0);
  assert.equal(parseCompletenessDecision('{"incomplete":true}').confidence, null);
});

test('hasJudgeableText: 纯表情/图片/视频没有文字就不判', () => {
  const emoji = msg('e1', '', { media: { type: 'emoji' } });
  assert.equal(hasJudgeableText([emoji], ['e1']), false);
  assert.equal(hasJudgeableText([msg('e2', '我跟你说')], ['e2']), true);
  assert.equal(hasJudgeableText([msg('e3', '我跟你说')], []), false);
  assert.equal(hasJudgeableText([msg('e4', '   ')], ['e4']), false);
});

test('buildCompletenessInput: 分开 pending/context，并带附件类型与标题', () => {
  const messages = [
    msg('old1', '昨天聊到一半'),
    msg('p1', '你猜怎么着'),
    msg('p2', '', { media: { type: 'video', title: '领导体验卡' } }),
  ];
  const parsed = JSON.parse(buildCompletenessInput({ conversation: { displayName: '皖江哈士奇', isGroup: false }, messages, pendingIds: ['p1', 'p2'] }));
  assert.equal(parsed.contactName, '皖江哈士奇');
  assert.deepEqual(parsed.pendingMessages.map(item => item.text), ['你猜怎么着', '']);
  assert.equal(parsed.pendingMessages[1].media.type, 'video');
  assert.equal(parsed.pendingMessages[1].media.title, '领导体验卡');
  assert.deepEqual(parsed.recentContext.map(item => item.text), ['昨天聊到一半']);
});

test('completenessWaitState: 未到期等待、到点过期、非法/空不激活', () => {
  const deadline = new Date(30_000).toISOString();
  const hold = { ids: ['a'], deadlineAt: deadline, waitMs: COMPLETENESS_WAIT_MS };
  assert.equal(completenessWaitState({ hold, now: 0 }).active, true);
  assert.equal(completenessWaitState({ hold, now: 30_000 }).expired, true);
  assert.equal(completenessWaitState({ hold: { ids: [], deadlineAt: deadline }, now: 0 }).active, false);
  assert.equal(completenessWaitState({ hold: { ids: ['a'], deadlineAt: 'bad' }, now: 0 }).expired, true);
  assert.equal(completenessWaitState({ hold: null, now: 0 }).active, false);
});

test('assess: 模型判未完整时返回 incomplete=true', async () => {
  const agent = new ChatAgent({ config, replyProvider: async () => '{"incomplete":true,"confidence":0.9,"reason":"引子后停顿"}' });
  const result = await agent.assessMessageCompleteness({ messages: [msg('m1', '我跟你说')], pendingIds: ['m1'], conversation: { displayName: '皖江哈士奇' } });
  assert.equal(result.incomplete, true);
  assert.equal(result.degraded, false);
});

test('assess: 无文字/纯媒体跳过，不调用模型', async () => {
  let calls = 0;
  const agent = new ChatAgent({ config, replyProvider: async () => { calls++; return '{}'; } });
  const result = await agent.assessMessageCompleteness({ messages: [msg('m1', '', { media: { type: 'emoji' } })], pendingIds: ['m1'] });
  assert.equal(result.incomplete, false);
  assert.equal(result.skipped, 'no-text');
  assert.equal(calls, 0);
});

test('assess: 模型异常、超时、格式不对都按完整降级', async () => {
  const throwing = new ChatAgent({ config, replyProvider: async () => { throw new Error('boom'); } });
  const r1 = await throwing.assessMessageCompleteness({ messages: [msg('m1', '在吗')], pendingIds: ['m1'] });
  assert.equal(r1.incomplete, false);
  assert.equal(r1.degraded, true);
  const garbage = new ChatAgent({ config, replyProvider: async () => '我觉得可以发' });
  const r2 = await garbage.assessMessageCompleteness({ messages: [msg('m1', '在吗')], pendingIds: ['m1'] });
  assert.equal(r2.incomplete, false);
  assert.equal(r2.degraded, true);
  const hang = new ChatAgent({ config, replyProvider: ({ signal }) => new Promise((resolve, reject) => { const keepAlive = setTimeout(() => reject(new Error('timeout')), 1_000); signal.addEventListener('abort', () => { clearTimeout(keepAlive); reject(new Error('timeout')); }); }) });
  const r3 = await hang.assessMessageCompleteness({ messages: [msg('m1', '在吗')], pendingIds: ['m1'], timeoutMs: 30 });
  assert.equal(r3.incomplete, false);
  assert.equal(r3.degraded, true);
});

test('源码接线：chat-service 有完整性门控、新消息重判、定时唤醒与到期取回', () => {
  const source = fs.readFileSync(path.join(here, '..', 'chat-service.mjs'), 'utf8');
  assert.match(source, /chat\/completeness\.mjs/);
  assert.match(source, /assessMessageCompleteness/);
  assert.match(source, /completeness\.decision/);
  assert.match(source, /completeness\.waiting/);
  assert.match(source, /completeness\.hold_expired/);
  assert.match(source, /completeness\.reply_after_wait/);
  assert.match(source, /scheduleCompletenessWake/);
  assert.match(source, /restoreCompletenessTimers/);
  assert.match(source, /completenessResumed/);
  assert.match(source, /completenessWait\?\.ids/);
});
