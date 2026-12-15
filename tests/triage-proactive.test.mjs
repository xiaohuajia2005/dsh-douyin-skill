import test from 'node:test';
import assert from 'node:assert/strict';
import { ChatAgent } from '../chat-agent.mjs';

const config = { apiKey: 'test-key', baseUrl: 'http://127.0.0.1:9', model: 'test-model' };
const make = reply => new ChatAgent({ config, replyProvider: async () => reply });

test('retry-now 被接受', async () => {
  const out = await make(JSON.stringify({ action: 'retry-now', reason: '只是重排' }))
    .triageProactiveFailure({ failureCode: 'CHAT_WATERMARK_CHANGED_DURING_WAIT', guard: { additionalCount: 0, allOverlapContentMatches: true } });
  assert.equal(out.action, 'retry-now');
  assert.equal(out.source, 'llm');
});

test('允许集合外的动作被拒绝', async () => {
  const out = await make(JSON.stringify({ action: 'click-send', reason: 'x' })).triageProactiveFailure({});
  assert.equal(out.action, null);
});

test('不是 JSON 时安全失败', async () => {
  const out = await make('我觉得可以发').triageProactiveFailure({});
  assert.equal(out.action, null);
  assert.equal(out.source, 'error');
});

test('guard 只暴露白名单字段', async () => {
  let captured = '';
  const agent = new ChatAgent({ config, replyProvider: async ({ messages }) => { captured = messages[0].content; return JSON.stringify({ action: 'retry-later', reason: 'ok' }); } });
  await agent.triageProactiveFailure({ guard: { expectedCount: 3, secretText: '别外传' } });
  assert.match(captured, /"expectedCount":3/);
  assert.doesNotMatch(captured, /secretText|别外传/);
});
