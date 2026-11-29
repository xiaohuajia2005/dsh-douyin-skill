import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { shouldLogCatchUpSkip, CATCHUP_SKIP_NOTICE_MS } from '../chat/catchup-notice.mjs';

const T0 = Date.parse('2026-11-23T14:05:45.000Z');
const messageId = 'msg:5a5e41a169393a792eba266cf20f9f0b067992138aee22a2762348cfddbffa21';

test('N1 第一次跳过要记，10 分钟内的重复不再刷日志', () => {
  const mark = {};
  assert.equal(shouldLogCatchUpSkip(mark, { messageId, reason: 'draft', phase: 'before-generate' }, T0), true);
  assert.equal(shouldLogCatchUpSkip(mark, { messageId, reason: 'draft', phase: 'before-generate' }, T0 + 60_000), false);
  assert.equal(shouldLogCatchUpSkip(mark, { messageId, reason: 'draft', phase: 'before-generate' }, T0 + 9 * 60_000), false);
  assert.equal(shouldLogCatchUpSkip(mark, { messageId, reason: 'draft', phase: 'before-generate' }, T0 + 11 * 60_000), true);
});

test('N2 换了原因或换了消息就重新记', () => {
  const mark = {};
  assert.equal(shouldLogCatchUpSkip(mark, { messageId, reason: 'draft' }, T0), true);
  assert.equal(shouldLogCatchUpSkip(mark, { messageId, reason: 'attachment' }, T0 + 1_000), true);
  assert.equal(shouldLogCatchUpSkip(mark, { messageId: 'msg:other', reason: 'attachment' }, T0 + 2_000), true);
});

test('N3 窗口边界按常量走，不是写死的分钟数', () => {
  const mark = {};
  assert.equal(CATCHUP_SKIP_NOTICE_MS, 10 * 60_000);
  assert.equal(shouldLogCatchUpSkip(mark, { messageId, reason: 'draft' }, T0), true);
  assert.equal(shouldLogCatchUpSkip(mark, { messageId, reason: 'draft' }, T0 + CATCHUP_SKIP_NOTICE_MS - 1), false);
  assert.equal(shouldLogCatchUpSkip(mark, { messageId, reason: 'draft' }, T0 + CATCHUP_SKIP_NOTICE_MS), true);
});

test('N4 水位缺失或时间戳坏掉时不吞日志', () => {
  assert.equal(shouldLogCatchUpSkip(null, { messageId, reason: 'draft' }, T0), true);
  assert.equal(shouldLogCatchUpSkip(undefined, { messageId, reason: 'draft' }, T0), true);
  assert.equal(shouldLogCatchUpSkip('x', { messageId, reason: 'draft' }, T0), true);
  const broken = { catchUpSkipNotice: { messageId, reason: 'draft', at: '不是时间' } };
  assert.equal(shouldLogCatchUpSkip(broken, { messageId, reason: 'draft' }, T0), true);
});

test('N5 只写这四个字段，不把草稿或正文带进来', () => {
  const mark = {};
  shouldLogCatchUpSkip(mark, { messageId, reason: 'draft', phase: 'before-send', draft: '不该被记录' }, T0);
  assert.deepEqual(Object.keys(mark.catchUpSkipNotice).sort(), ['at', 'messageId', 'phase', 'reason']);
  assert.equal(JSON.stringify(mark).includes('不该被记录'), false);
});

test('N6 补答的两个跳过点都接上了去重，且仍记同一个事件名', () => {
  const text = readFileSync(new URL('../chat-service.mjs', import.meta.url), 'utf8');
  assert.equal(text.match(/chat\.catch_up_skipped_manual/g).length, 2, '两个跳过点仍用同一个事件名');
  assert.equal(text.match(/shouldLogCatchUpSkip\(mark, \{ messageId/g).length, 2, '两个跳过点都要先过一遍去重');
});
