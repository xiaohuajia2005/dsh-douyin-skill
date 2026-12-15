// tests/event-log.test.mjs —— 事件日志轮转/压缩/过期/正文脱敏（2026-12-15 审计 P0）
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import {
  BODY_PLACEHOLDER, sanitizeEventForLog, appendEventLog, recentEventLog,
  readEventLinesForDay, readEventsForDay, listEventArchives,
} from '../service/event-log.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'event-log-'));
const SH_DAY = (iso) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(iso));

test('L1 默认不落消息正文：替换为长度+摘要，审计字段保留', () => {
  const event = {
    at: '2026-12-15T12:00:00.000Z', localAt: '12-15 20:00', day: '2026-12-15', type: 'reply.sent',
    recipientId: 'conv:x', messageId: 'msg:1', text: '今晚吃啥呢', message: '诊断说明',
    messages: [{ id: 'm1', sender: 'incoming', text: '你好呀', media: { type: 'shared-work', title: '标题' } }],
    items: [{ text: '早上好' }], samples: ['样本文本', ''], repeated: ['重复的话'],
  };
  const stored = sanitizeEventForLog(event);
  assert.equal(stored.text, BODY_PLACEHOLDER);
  assert.equal(stored.textLength, 5);
  assert.match(stored.textDigest, /^[a-f0-9]{12}$/);
  assert.equal(stored.messages[0].text, BODY_PLACEHOLDER);
  assert.equal(stored.messages[0].textLength, 3);
  assert.equal(stored.messages[0].media.title, '标题');
  assert.equal(stored.items[0].text, BODY_PLACEHOLDER);
  assert.deepEqual(stored.samples, [BODY_PLACEHOLDER, '']);
  assert.deepEqual(stored.repeated, [BODY_PLACEHOLDER]);
  assert.equal(stored.message, '诊断说明');
  assert.equal(stored.recipientId, 'conv:x');
  assert.equal(stored.messageId, 'msg:1');
  const serialized = JSON.stringify(stored);
  assert.equal(serialized.includes('今晚吃啥'), false);
  assert.equal(serialized.includes('你好呀'), false);
  assert.equal(serialized.includes('早上好'), false);
});

test('L2 显式开启正文落盘时原样保留', () => {
  const event = { type: 'reply.sent', text: '今晚吃啥呢' };
  assert.equal(sanitizeEventForLog(event, { includeBodies: true }).text, '今晚吃啥呢');
});

test('L3 同一天追加不轮转，跨日轮转并 gzip 压缩', () => {
  const dir = tmp();
  const file = path.join(dir, 'chat-events.jsonl');
  const firstAt = Date.parse('2026-12-15T15:00:00Z'); // 上海 12-15 23:00
  const secondAt = Date.parse('2026-12-15T16:30:00Z'); // 上海 12-16 00:30
  appendEventLog(file, { at: new Date(firstAt).toISOString(), day: '2026-12-15', type: 'a', text: '第一条' }, { now: firstAt });
  appendEventLog(file, { at: new Date(firstAt + 1000).toISOString(), day: '2026-12-15', type: 'b' }, { now: firstAt + 1000 });
  assert.equal(listEventArchives(file).length, 0);
  appendEventLog(file, { at: new Date(secondAt).toISOString(), day: '2026-12-16', type: 'c', text: '第二天' }, { now: secondAt });
  const archives = listEventArchives(file);
  assert.equal(archives.length, 1);
  assert.equal(archives[0].name, 'chat-events.2026-12-15.1.jsonl.gz');
  const history = zlib.gunzipSync(fs.readFileSync(archives[0].path)).toString('utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(history.map(item => item.type), ['a', 'b']);
  assert.equal(history[0].text, BODY_PLACEHOLDER);
  const active = fs.readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(active.map(item => item.type), ['c']);
  assert.equal(active[0].text, BODY_PLACEHOLDER);
});

test('L4 超过大小上限在同一天内轮转，序号递增', () => {
  const dir = tmp();
  const file = path.join(dir, 'chat-events.jsonl');
  const now = Date.parse('2026-12-15T12:00:00Z');
  for (let index = 0; index < 4; index += 1) {
    appendEventLog(file, { at: new Date(now + index).toISOString(), day: '2026-12-15', type: `e${index}`, padding: 'x'.repeat(120) }, { now: now + index, maxBytes: 300 });
  }
  const archives = listEventArchives(file);
  assert.equal(archives.length, 3);
  assert.deepEqual(archives.map(item => item.seq), [1, 2, 3]);
  assert.equal(archives.every(item => item.gzip), true);
});

test('L5 过期归档按保留天数删除；新归档不受影响', () => {
  const dir = tmp();
  const file = path.join(dir, 'chat-events.jsonl');
  const old = path.join(dir, 'chat-events.2020-01-01.1.jsonl.gz');
  fs.writeFileSync(old, zlib.gzipSync(Buffer.from('{"type":"ancient"}\n')));
  const recent = path.join(dir, 'chat-events.2026-12-10.1.jsonl.gz');
  fs.writeFileSync(recent, zlib.gzipSync(Buffer.from('{"type":"recent"}\n')));
  const now = Date.parse('2026-12-15T12:00:00Z');
  appendEventLog(file, { at: new Date(now).toISOString(), day: '2026-12-15', type: 'today' }, { now, retentionDays: 14 });
  assert.equal(fs.existsSync(old), false, '超过 14 天的归档应删除');
  assert.equal(fs.existsSync(recent), true, '5 天前的归档应保留');
  assert.equal(fs.existsSync(file), true);
});

test('L6 轮转后最近事件与指定日期读取都能跨归档拿回数据', () => {
  const dir = tmp();
  const file = path.join(dir, 'chat-events.jsonl');
  const firstAt = Date.parse('2026-12-15T15:00:00Z');
  const secondAt = Date.parse('2026-12-15T16:30:00Z');
  appendEventLog(file, { at: new Date(firstAt).toISOString(), day: '2026-12-15', type: 'old', text: '旧消息正文' }, { now: firstAt });
  appendEventLog(file, { at: new Date(secondAt).toISOString(), day: '2026-12-16', type: 'new', text: '新消息正文' }, { now: secondAt });
  const recent = recentEventLog(file, 10);
  assert.deepEqual(recent.map(item => item.type), ['old', 'new']);
  const day15 = readEventsForDay(file, '2026-12-15');
  assert.deepEqual(day15.map(item => item.type), ['old']);
  assert.equal(day15[0].text, BODY_PLACEHOLDER);
  const lines16 = readEventLinesForDay(file, '2026-12-16');
  assert.equal(lines16.some(line => JSON.parse(line).type === 'new'), true);
  // 不同前缀的日志文件（safety/comment）也适用同一套轮转命名。
  assert.equal(SH_DAY(firstAt), '2026-12-15');
});
