import test from 'node:test';
import assert from 'node:assert/strict';
import { collectRescanFindings, formatRescan } from '../service/rescan-findings.mjs';

// 时间基准：水位最后一次核对在 11-26 13:00Z（= 21:00 北京时间）
const CHECKED = '2026-11-26T13:00:00.000Z';
const after = (minutes) => new Date(Date.parse(CHECKED) + minutes * 60_000).toISOString();
const before = (minutes) => new Date(Date.parse(CHECKED) - minutes * 60_000).toISOString();

const msg = (id, sender, at, text = '', extra = {}) => ({ id, sender, sentAt: at, text, ...extra });

test('F1 只挑"上次核对之后到达、且没进水位"的入站消息', () => {
  const messages = [
    msg('a', 'incoming', before(30), '核对之前的旧消息'),
    msg('b', 'incoming', after(5), '被杀之前刚到的'),
    msg('c', 'outgoing', after(6), '我自己发的'),
    msg('d', 'incoming', after(7), '已经在水位里'),
  ];
  const found = collectRescanFindings(messages, { seen: ['d'], lastCheckedAt: CHECKED });
  assert.equal(found.total, 1);
  assert.deepEqual(found.items.map(item => item.id), ['b']);
});

test('F2 水位里没有 lastCheckedAt 时退化成最近 7 天', () => {
  const now = Date.parse('2026-11-26T14:00:00.000Z');
  const messages = [
    msg('old', 'incoming', '2026-10-01T00:00:00.000Z', '上个月的消息'),
    msg('recent', 'incoming', '2026-11-25T00:00:00.000Z', '昨天的消息'),
  ];
  const found = collectRescanFindings(messages, { seen: [] }, { now });
  assert.deepEqual(found.items.map(item => item.id), ['recent']);
});

test('F3 消息时间读不出时按"可能漏了"计入，不静默丢掉', () => {
  const found = collectRescanFindings([msg('x', 'incoming', null, '只有相对时间')], { seen: [], lastCheckedAt: CHECKED });
  assert.equal(found.total, 1);
  assert.equal(found.items[0].at, null);
});

test('F4 超过 limit 只留前几条，但 total 统计全部', () => {
  const messages = Array.from({ length: 9 }, (_, index) => msg(`m${index}`, 'incoming', after(index + 1), `第${index}条`));
  const found = collectRescanFindings(messages, { seen: [], lastCheckedAt: CHECKED }, { limit: 3 });
  assert.equal(found.total, 9);
  assert.equal(found.items.length, 3);
});

test('F5 预览截到 20 字，非文字消息给标记，空正文给空串', () => {
  const found = collectRescanFindings([
    msg('long', 'incoming', after(1), '一二三四五六七八九十一二三四五六七八九十超出部分'),
    msg('media', 'incoming', after(2), '', { media: { type: 'image' } }),
    msg('empty', 'incoming', after(3), '   '),
  ], { seen: [], lastCheckedAt: CHECKED });
  assert.equal(found.items[0].preview, '一二三四五六七八九十一二三四五六七八九十…');
  assert.equal(found.items[0].preview.length, 21, '20 字 + 一个省略号');
  assert.equal(found.items[1].preview, '[非文字消息]');
  assert.equal(found.items[2].preview, '');
});

test('F6 结构不对的输入返回空结果而不是抛错', () => {
  assert.deepEqual(collectRescanFindings(null, null), { total: 0, items: [] });
  assert.deepEqual(collectRescanFindings([null, 42, { sender: 'incoming' }], { seen: [] }), { total: 0, items: [] }, '没有 id 的消息不能进清单');
});

test('F7 已进水位但重复出现的 id 只算一次（按 id 去重）', () => {
  const found = collectRescanFindings([msg('dup', 'incoming', after(1), 'x'), msg('dup', 'incoming', after(1), 'x')], { seen: [], lastCheckedAt: CHECKED });
  assert.equal(found.total, 1, '同一条消息在页面里出现两次不该报两条');
});

test('F8 formatRescan 三种组合的文案', () => {
  const clean = formatRescan({ contacts: 4, findings: 0, uncertain: 0 });
  assert.match(clean.message, /已重扫 4 个会话/);
  assert.match(clean.message, /未发现漏掉的入站消息/);
  assert.match(clean.message, /未自动补发/);

  const found = formatRescan({ contacts: 4, findings: 2, uncertain: 1 });
  assert.match(found.message, /发现 2 条未回复的入站消息/);
  assert.match(found.message, /1 条发送未确认/);

  const partial = formatRescan({ contacts: 0, findings: 0, uncertain: 0, failed: 2 });
  assert.match(partial.message, /2 个会话没能读到/);
});
