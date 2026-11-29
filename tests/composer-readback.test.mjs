import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { composerComparable } from '../chat-browser.mjs';
import { ChatService } from '../chat-service.mjs';

// ---- 回读比对：输入框表达不了空行，比对前必须压平 ----
test('R1 两段之间空一行，与输入框回读的单换行视为一致', () => {
  assert.equal(composerComparable('甲\n\n乙'), composerComparable('甲\n乙'));
});

test('R2 连续三四个空行同样压平', () => {
  assert.equal(composerComparable('甲\n\n\n\n乙'), '甲\n乙');
});

test('R3 单换行是真实差异，不能被压掉', () => {
  assert.notEqual(composerComparable('甲\n乙'), composerComparable('甲 乙'));
  assert.equal(composerComparable('甲\n乙'), '甲\n乙');
});

test('R4 零宽字符与首尾空白照旧清掉', () => {
  assert.equal(composerComparable('\u200b甲\u200b'), '甲');
  assert.equal(composerComparable('  甲  '), '甲');
  assert.equal(composerComparable('\u200b\u200b'), '');
});

test('R5 CRLF 与 LF 视为同一份内容', () => {
  assert.equal(composerComparable('甲\r\n乙'), composerComparable('甲\n乙'));
  assert.equal(composerComparable('甲\r\n\r\n乙'), '甲\n乙');
});

test('R6 正文真的被改了要能看出来（不是无脑放过）', () => {
  assert.notEqual(composerComparable('甲\n\n乙'), composerComparable('甲\n丙'));
  assert.notEqual(composerComparable('甲\n\n乙'), composerComparable('甲'));
});

// ---- 补答额度：两次尝试之间必须留间隔 ----
const contact = { id: 'conv:test', name: '测试', isGroup: false };
// 尾消息要比 minAgeMinutes（默认 1 分钟）老一点，否则归正常流程而不是补答。
const sentAt = new Date(Date.now() - 2 * 60_000).toISOString();
const message = { id: 'msg:tail', sender: 'incoming', kind: 'text', text: '你去给我做', nativeCreatedAt: sentAt, sentAt };

function stateDir() {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-catchup-'));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}
const eligible = (dir, mark) => ChatService.prototype.catchUpEligible.call({ running: true, stateDir: dir }, contact, mark, [message]);

test('G1 第一次补答照常放行', () => {
  const { dir, cleanup } = stateDir();
  try {
    assert.ok(eligible(dir, { seen: [message.id] }));
  } finally { cleanup(); }
});

test('G2 一分钟内不重复补答，免得两次额度被瞬间烧光', () => {
  const { dir, cleanup } = stateDir();
  try {
    const mark = { seen: [message.id], catchUp: { id: message.id, attempts: 1, at: new Date(Date.now() - 60_000).toISOString() } };
    assert.equal(eligible(dir, mark), null, '1 分钟前刚试过，应当等间隔');
  } finally { cleanup(); }
});

test('G3 过了间隔就允许第二次', () => {
  const { dir, cleanup } = stateDir();
  try {
    const mark = { seen: [message.id], catchUp: { id: message.id, attempts: 1, at: new Date(Date.now() - 11 * 60_000).toISOString() } };
    const result = eligible(dir, mark);
    assert.ok(result);
    assert.equal(result.attempts, 2);
  } finally { cleanup(); }
});

test('G4 额度用满仍然彻底停下，间隔不越过上限', () => {
  const { dir, cleanup } = stateDir();
  try {
    const mark = { seen: [message.id], catchUp: { id: message.id, attempts: 2, at: new Date(Date.now() - 60 * 60_000).toISOString() } };
    assert.equal(eligible(dir, mark), null);
  } finally { cleanup(); }
});

// R7：同一份草稿在发送链路上要比对两次（写入后一次、点击前等待期一次）。
// 1.4.26 只改了第一处，两段式正文于是在第二处被拦，报成"发送按钮变化"（11-27 23:03 实例）。
// 这条守住"两处同口径"，避免又只改一半。
test('R7 发送链路上不再有逐字比对草稿的残留', () => {
  const source = readFileSync(new URL('../chat-browser.mjs', import.meta.url), 'utf8');
  assert.equal(/readableDraft\(await editor\.innerText\(\)\)\s*!==\s*readableDraft\(message\)/.test(source), false, '两段式正文会被这一处再次拦下');
  assert.ok((source.match(/composerComparable\(await editor\.innerText\(\)\)/g) || []).length >= 2, '写入后与等待期都要用同一口径比对');
  // 空草稿判定仍用 readableDraft：那里问的是"有没有残留内容"，与段落结构无关。
  assert.match(source, /readableDraft\(await editor\.innerText\(\)\)\s*\)/);
});

test('R8 两段式正文在两处比对里都能通过，单换行仍算差异', () => {
  const intended = '刚说了咸你还馋，真是服了你\n\n我做的你可别嫌难吃';
  const readback = '刚说了咸你还馋，真是服了你\n我做的你可别嫌难吃';
  assert.equal(composerComparable(readback), composerComparable(intended), '输入框吞掉段间空行，仍需判为同一内容');
  assert.notEqual(composerComparable('甲\n乙'), composerComparable('甲乙'), '真实换行不能被抹平');
  assert.notEqual(composerComparable('甲\n乙'), composerComparable('甲\n丙'), '内容被改必须仍然不等');
});
