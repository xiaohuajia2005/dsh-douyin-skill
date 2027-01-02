// 2026-12-24 回归：用户007会话里「随口编的像素小鱼」被说成真实经历、被追问时反说对方记岔、
// 把「未识别的消息附件」占位说成小鱼图。这里锁住 chat-agent 的 IMAGINATION_GUARD 硬规则。
import test from 'node:test';
import assert from 'node:assert/strict';
import { IMAGINATION_GUARD } from '../chat-agent.mjs';

test('G1 规则明确禁止把想象/玩笑当真实经历，并要求认账、不反指对方记岔', () => {
  assert.ok(IMAGINATION_GUARD.includes('不编造自己做过的事'));
  assert.ok(IMAGINATION_GUARD.includes('不要把想象、比喻、玩笑或小剧场当成真实经历来讲'));
  assert.ok(IMAGINATION_GUARD.includes('先认账'));
  assert.ok(IMAGINATION_GUARD.includes('不要改口说对方记岔了'));
  assert.ok(IMAGINATION_GUARD.includes('不要继续假装那东西存在'));
});

test('G2 规则把「未识别的消息附件」限定为平台占位，不允许对用户说附件未识别/图没显示', () => {
  assert.ok(IMAGINATION_GUARD.includes('未识别的消息附件'));
  assert.ok(IMAGINATION_GUARD.includes('只是平台读不出内容的占位'));
  assert.ok(IMAGINATION_GUARD.includes('不要对用户说“附件显示未识别/没收到画面/图没显示出来”'));
  assert.ok(IMAGINATION_GUARD.includes('不要把对方随手发的表情包当成让你看的图'));
});

test('G3 证据边界：没看过就直说没看到，不脑补细节；长度可控', () => {
  assert.ok(IMAGINATION_GUARD.includes('没看过就直说没看到，不脑补细节'));
  assert.ok(IMAGINATION_GUARD.length < 1200, '规则不能太长，避免挤占上下文');
});
