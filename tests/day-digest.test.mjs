// ============================================================
// 每日对话日报（2026-12-12）
//
// 背景：短期上下文只有 20~30 条，高频好友一天七十多轮，昨天必然被挤出窗口；
// 记忆星图只抽命题式 facts，也答不了「昨天聊了什么」。反馈里「记不得昨天的对话」
// 就是这两处叠加，不是记忆模块坏了。
//
// 这组测试锁四件事：
//   D1 日期口径按北京时间，跨 UTC 日界不能算错天；
//   D2 事件还原只收当天、区分对方/我，敏感内容不进日报；
//   D3 模型不可用时仍写一份降级日报，知识库里不能出现"空文件"；
//   D4 按会话分片生成（每次最多两个），已生成的摘要不重复调模型。
// ============================================================
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ChatAgent } from '../chat-agent.mjs';
import { ChatService } from '../chat-service.mjs';
import {
  digestDay, digestPaths, collectDayTranscript, sanitizeDigestText, fallbackSummary,
  normalizeDigestReply, renderDigestMarkdown, writeDayDigest, readDayDigest,
  recentDigestLines, readTailLines, buildDayDigestPrompts,
} from '../service/day-digest.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'day-digest-'));
const day = '2026-12-12';
const event = (type, extra = {}) => JSON.stringify({ day, localAt: '12-12 21:00', ...extra, type });
const incoming = (recipientId, text, media = null) => event('message.received', { recipientId, messages: [{ id: 'm1', sender: 'incoming', text, media }] });
const outgoing = (recipientId, text) => event('reply.sent', { recipientId, text });

test('D1 日报日期按北京时间算，跨 UTC 日界不串天', () => {
  assert.equal(digestDay(Date.parse('2026-12-12T15:30:00Z')), '2026-12-12', '23:30 仍是 12 号');
  assert.equal(digestDay(Date.parse('2026-12-12T17:00:00Z')), '2026-12-13', '01:00 已经到 13 号');
  assert.equal(digestDay(Date.parse('2026-12-11T16:00:00Z')), '2026-12-12', '00:00 整要算新的一天');
});

test('D2 写入路径按年/月分目录，非法日期直接拒绝', () => {
  const paths = digestPaths('/wiki', day);
  assert.ok(paths.json.endsWith(path.join('digest', '2026', '12', '12.json')), paths.json);
  assert.ok(paths.markdown.endsWith(path.join('digest', '2026', '12', '12.md')), paths.markdown);
  assert.throws(() => digestPaths('/wiki', '2026-12-32'), /YYYY-MM-DD/);
  assert.throws(() => digestPaths('/wiki', ''), /YYYY-MM-DD/);
});

test('D3 事件还原只收当天、分对方和我，媒体只留标题', () => {
  const lines = [
    incoming('conv:a', '在刷纯稚，萌马，飞雪'),
    outgoing('conv:a', '这几个我先记下'),
    incoming('conv:a', '   '),
    incoming('conv:a', '你看看这个', { type: 'shared-work', title: '一条分享' }),
    incoming('conv:a', '又一条', { type: 'shared-work', title: '未识别的消息附件' }),
    incoming('conv:b', '今天好累'),
    JSON.stringify({ day: '2026-12-11', type: 'reply.sent', recipientId: 'conv:a', text: '昨天的消息' }),
    'not json',
  ];
  const records = collectDayTranscript(lines, { day });
  const a = records.find(item => item.id === 'conv:a');
  assert.equal(a.incoming, 3, '空文本不算一条');
  assert.equal(a.outgoing, 1);
  assert.equal(a.lines.length, 4);
  assert.equal(a.titles[0], '一条分享');
  assert.equal(a.titles.length, 1, '「未识别的消息附件」这种占位不该当成标题');
  assert.deepEqual(a.lines.map(item => item.from), ['对方', '我', '对方', '对方']);
  assert.equal(records.find(item => item.id === 'conv:b').incoming, 1);
  assert.ok(!JSON.stringify(records).includes('昨天的消息'), '别的日期不能混进来');
});

test('D4 敏感内容不进日报，长句截断', () => {
  assert.equal(sanitizeDigestText('我的验证码是 123456'), '', '验证码整条丢弃');
  assert.equal(sanitizeDigestText('把银行卡号发我'), '');
  assert.equal(sanitizeDigestText('记住这个梗'), '记住这个梗');
  assert.equal(sanitizeDigestText('一'.repeat(300), 20).length, 20);
  assert.equal(sanitizeDigestText('  \n\t'), '');
  assert.equal(sanitizeDigestText('[今天 21:04] 扭胯那下确实带感'), '扭胯那下确实带感', '上下文时间前缀要剥掉，别写进日报');
  assert.equal(sanitizeDigestText('[12-02 21:14] 秋天一下出来了'), '秋天一下出来了');
  assert.equal(sanitizeDigestText('他说十点才起，21:04 才回我'), '他说十点才起，21:04 才回我', '正文中间提到时间不动');
});

test('D5 降级摘要取末尾几句，不编造', () => {
  const lines = [
    { from: '对方', text: 'a' }, { from: '对方', text: 'b' },
    { from: '对方', text: 'c' }, { from: '对方', text: 'd' },
    { from: '我', text: 'e' }, { from: '我', text: 'f' }, { from: '我', text: 'g' },
  ];
  const text = fallbackSummary(lines);
  assert.match(text, /^对方：b；对方：c；对方：d；我：f；我：g$/, text);
  assert.equal(fallbackSummary([]), '');
  assert.equal(fallbackSummary([{ from: '我', text: '[表情]' }, { from: '我', text: '刚回来' }]), '我：刚回来', '表情不该占摘要位置');
});

test('D6 模型结果缺话题时标降级并回退到末尾摘要', () => {
  const lines = [{ from: '对方', text: '在刷纯稚' }];
  const value = normalizeDigestReply({ mood: '轻松' }, lines);
  assert.equal(value.degraded, true, '没有话题说明模型没给出可用结果');
  assert.match(value.summary, /在刷纯稚/);
  const good = normalizeDigestReply({ topics: ['纯稚', '飞雪'], mood: '轻松', promises: ['找飞雪出处'], summary: '聊了新番' }, lines);
  assert.equal(good.degraded, false);
  assert.deepEqual(good.topics, ['纯稚', '飞雪']);
});

test('D7 日报 Markdown 能直接看：日期、会话、话题、约定都在', () => {
  const md = renderDigestMarkdown({
    day, generatedAt: '2026-12-12T14:30:00.000Z', degraded: false,
    contacts: [{ key: 'conv:a', name: '阿瓦达啃大瓜', incoming: 3, outgoing: 2, topics: ['纯稚', '飞雪'], mood: '轻松', promises: ['找飞雪出处'], followups: ['生日蛋糕进度'], summary: '聊了新番和生日。' }],
  });
  assert.match(md, /抖音私信日报 · 2026-12-12/);
  assert.match(md, /阿瓦达啃大瓜/);
  assert.match(md, /收到 3 条 \/ 回复 2 条/);
  assert.match(md, /话题：纯稚、飞雪/);
  assert.match(md, /约定：找飞雪出处/);
  assert.match(md, /待跟进：生日蛋糕进度/);
  assert.match(md, /收到 3 条，回复 2 条/);
});

test('D8 写盘后能读回，finalized 与 degraded 保留', () => {
  const root = tmp();
  writeDayDigest({ root, day, data: { finalized: true, degraded: false, contacts: [{ key: 'conv:a', name: '某人', incoming: 1, outgoing: 1, topics: ['x'], summary: 'y' }] } });
  const back = readDayDigest({ root, day });
  assert.equal(back.day, day);
  assert.equal(back.finalized, true);
  assert.equal(back.degraded, false);
  assert.equal(back.contacts[0].name, '某人');
  assert.ok(fs.existsSync(digestPaths(root, day).markdown), 'md 必须一起落盘，知识库里给人看的就是它');
});

test('D9 日报损坏时读回 null，不抛错挡住回复', () => {
  const root = tmp();
  const paths = digestPaths(root, day);
  fs.mkdirSync(path.dirname(paths.json), { recursive: true });
  fs.writeFileSync(paths.json, '{坏掉的', 'utf8');
  assert.equal(readDayDigest({ root, day }), null);
  assert.equal(readDayDigest({ root, day: '2026-12-11' }), null, '没有文件也是 null');
});

test('D10 注入只给指定联系人、只给最近两天', () => {
  const root = tmp();
  const now = Date.parse('2026-12-12T14:00:00Z');
  writeDayDigest({ root, day: '2026-12-11', now, data: { finalized: true, contacts: [{ key: 'conv:a', name: '阿瓦达', topics: ['纯稚', '飞雪'], promises: ['找飞雪出处'], summary: '昨天聊了新番。' }] } });
  writeDayDigest({ root, day: '2026-12-09', now, data: { finalized: true, contacts: [{ key: 'conv:a', name: '阿瓦达', topics: ['太老的'], summary: '很久以前。' }] } });
  const text = recentDigestLines({ root, days: 2, contactId: 'conv:a', now });
  assert.match(text, /昨天（12-11）聊过：纯稚、飞雪/);
  assert.match(text, /约好：找飞雪出处/);
  assert.ok(!text.includes('太老的'), '超过两天的内容不该挤进注入');
  assert.equal(recentDigestLines({ root, days: 2, contactId: 'conv:b', now }), '', '别人的日报不能串台');
});

test('D20 前天的称呼要对，超长时整段取舍不切半句', () => {
  const root = tmp();
  const now = Date.parse('2026-12-12T14:00:00Z');
  // 单条 promise 会被裁到 60 字，用两条凑出接近上限的第一段，第二段自然放不下。
  const long = '甲'.repeat(60);
  writeDayDigest({ root, day: '2026-12-11', now, data: { finalized: true, contacts: [{ key: 'conv:a', name: '阿瓦达', topics: ['纯稚'], promises: [long, '乙'.repeat(60)] }] } });
  writeDayDigest({ root, day: '2026-12-10', now, data: { finalized: true, contacts: [{ key: 'conv:a', name: '阿瓦达', topics: ['二胡'] }] } });
  const text = recentDigestLines({ root, days: 2, contactId: 'conv:a', now, maximum: 150 });
  assert.match(text, /^昨天（12-11）聊过：/, '第一天必须完整保留');
  assert.ok(!/昨天（12-1[0-9]）前两天/.test(text), '不能再说成「昨天…前两天」');
  assert.ok(!text.includes('前天（12-10）'), '放不下就整段丢掉，不切半句');
  const roomy = recentDigestLines({ root, days: 2, contactId: 'conv:a', now, maximum: 800 });
  assert.match(roomy, /前天（12-10）聊过：二胡/, '放得下时前天的内容要带上正确的称呼');
});

test('D11 事件文件只读尾部一段', () => {
  const file = path.join(tmp(), 'chat-events.jsonl');
  const rows = Array.from({ length: 40 }, (_, index) => `{"n":${index}}`);
  fs.writeFileSync(file, rows.join('\n') + '\n', 'utf8');
  const tail = readTailLines(file, 120);
  assert.ok(tail.length < 40, '尾部截断没生效');
  assert.ok(tail.at(-1).includes('"n":39'), '最后一行必须读到');
  assert.deepEqual(readTailLines(path.join(tmp(), 'missing.jsonl'), 120), []);
});

test('D12 摘要提示词带上日期、名字和对话原文', () => {
  const { system, user } = buildDayDigestPrompts({ name: '阿瓦达啃大瓜', day, lines: [{ from: '对方', text: '在刷纯稚' }] });
  assert.match(system, /不推测/);
  assert.match(user, /2026-12-12/);
  assert.match(user, /阿瓦达啃大瓜/);
  assert.match(user, /对方：在刷纯稚/);
  assert.match(user, /topics/);
});

test('D13 summarizeDay 走宿主通道解析 JSON，坏 JSON 直接报错', async () => {
  const agent = new ChatAgent({ config: { apiKey: '', baseUrl: '', model: 'deepseek-flash' }, replyProvider: async () => ({ text: '{"topics":["纯稚","飞雪"],"mood":"轻松","promises":["找飞雪出处"],"followups":[],"summary":"聊了新番。"}', usage: { totalTokens: 300 } }) });
  const value = await agent.summarizeDay({ name: '阿瓦达啃大瓜', day, lines: [{ from: '对方', text: '在刷纯稚，萌马，飞雪' }] });
  assert.deepEqual(value.topics, ['纯稚', '飞雪']);
  assert.equal(value.usage.totalTokens, 300);
  const broken = new ChatAgent({ config: { apiKey: 'k', baseUrl: 'http://127.0.0.1:1' }, fetchImpl: async () => ({ ok: true, json: async () => ({ choices: [{ finish_reason: 'stop', message: { content: '不是JSON' } }] }) }) });
  await assert.rejects(() => broken.summarizeDay({ name: 'x', day, lines: [{ from: '对方', text: 'y' }] }), /有效JSON/);
  const noChannel = new ChatAgent({ config: { apiKey: '', baseUrl: '', model: 'm' } });
  await assert.rejects(() => noChannel.summarizeDay({ name: 'x', day, lines: [{ from: '对方', text: 'y' }] }), /模型通道/);
});

function digestService(logFile, { summarize } = {}) {
  const svc = Object.create(ChatService.prototype);
  svc.stateDir = path.dirname(logFile);
  svc.logFile = logFile;
  svc.config = {};
  svc.memory = { state: { contacts: { 'conv:a': { name: '阿瓦达啃大瓜' }, 'conv:b': { name: '四文鱼' } } } };
  svc.log = () => {};
  svc.agent = { source: 'dsh', config: { model: 'deepseek-flash' }, usageLedger: null, summarizeDay: summarize || (async ({ name }) => ({ topics: [name + '的话题'], mood: '轻松', promises: [], followups: [], summary: `和${name}聊了会天。`, degraded: false, usage: { totalTokens: 120 } })) };
  return svc;
}

test('D14 每次最多生成两个会话，剩下留到下一轮并保持未定稿', async () => {
  const root = tmp();
  const logFile = path.join(root, 'chat-events.jsonl');
  fs.writeFileSync(logFile, [
    incoming('conv:a', '在刷纯稚'), outgoing('conv:a', '记下了'),
    incoming('conv:b', '今天好累'), outgoing('conv:b', '早点睡'),
    incoming('conv:c', '第三个会话'),
  ].join('\n') + '\n', 'utf8');
  process.env.DOUYIN_WIKI_ROOT = root;
  try {
    let calls = 0;
    const svc = digestService(logFile, { summarize: async ({ name }) => { calls += 1; return { topics: [name], mood: '', promises: [], followups: [], summary: 'x', degraded: false, usage: { totalTokens: 100 } }; } });
    svc.memory.state.contacts['conv:c'] = { name: '第三个' };
    const first = await svc.buildDayDigest({ day, budget: 2 });
    assert.equal(calls, 2, '一次只该调两次模型');
    assert.equal(first.contacts.length, 3);
    assert.equal(first.finalized, false, '还有会话没生成，不能算定稿');
    // 额度用完只是排队，不是模型失败：标成 degraded 会让知识库里看起来像日报坏了。
    const queued = first.contacts.find(item => !item.summary);
    assert.equal(queued.pending, true, '排队的会话要标 pending');
    assert.equal(queued.degraded, false, '排队不能算降级');
    const markdown = fs.readFileSync(digestPaths(root, day).markdown, 'utf8');
    assert.match(markdown, /本轮额度用完，下一轮补齐/, '知识库不能只剩一个空标题');
    assert.match(markdown, /还有 1 个会话排队/, '顶部要说明还有几个没生成');
    const second = await svc.buildDayDigest({ day, budget: 2 });
    assert.equal(calls, 3, '第二次只补还没生成的第三个会话');
    assert.equal(second.finalized, true, '补全最后一个会话后应定稿');
    const third = await svc.buildDayDigest({ day, budget: 2 });
    assert.equal(calls, 3, '第三次全部复用，不该再调模型');
    assert.equal(third.finalized, true, '已经定稿的日报保持定稿');
    assert.equal(third.contacts.length, 3);
    assert.ok(fs.existsSync(digestPaths(root, day).markdown));
  } finally { delete process.env.DOUYIN_WIKI_ROOT; }
});

test('D16 知识库首页生成日报索引，按日期倒序', () => {
  const root = tmp();
  writeDayDigest({ root, day: '2026-12-10', data: { finalized: true, contacts: [] } });
  writeDayDigest({ root, day: '2026-12-12', data: { finalized: true, contacts: [] } });
  const index = fs.readFileSync(path.join(root, 'digest', 'index.md'), 'utf8');
  assert.match(index, /# 私信日报索引/);
  assert.match(index, /\[2026-12-12\]\(2026\/12\/12\.md\)/, '链接相对 index.md 本身，不能再带一层 digest/');
  assert.ok(index.indexOf('2026-12-12') < index.indexOf('2026-12-10'), '最新的日期要排在前面');
});

test('D17 没有对话的日子不写空日报', async () => {
  const root = tmp();
  const logFile = path.join(root, 'chat-events.jsonl');
  fs.writeFileSync(logFile, incoming('conv:a', '昨天的') .replace(`"day":"${day}"`, '"day":"2026-12-11"') + '\n', 'utf8');
  process.env.DOUYIN_WIKI_ROOT = root;
  try {
    const svc = digestService(logFile);
    assert.equal(await svc.buildDayDigest({ day }), null, '那天没说话就不该产出日报');
    assert.equal(readDayDigest({ root, day }), null);
  } finally { delete process.env.DOUYIN_WIKI_ROOT; }
});

test('D18 日报也记进用量账本，成本在面板上看得见', async () => {
  const root = tmp();
  const logFile = path.join(root, 'chat-events.jsonl');
  fs.writeFileSync(logFile, [incoming('conv:a', '在刷纯稚'), outgoing('conv:a', '记下了')].join('\n') + '\n', 'utf8');
  process.env.DOUYIN_WIKI_ROOT = root;
  try {
    const { UsageLedger } = await import('../usage-ledger.mjs');
    const ledger = new UsageLedger({ stateDir: tmp() });
    const svc = digestService(logFile, { summarize: async () => ({ topics: ['纯稚'], mood: '', promises: [], followups: [], summary: '聊了新番。', degraded: false, usage: { totalTokens: 321 } }) });
    svc.agent.usageLedger = ledger;
    await svc.buildDayDigest({ day });
    const group = ledger.state().groups.find(item => item.kind === 'task');
    assert.ok(group, '日报用量没进账本');
    assert.equal(group.totalTokens, 321);
  } finally { delete process.env.DOUYIN_WIKI_ROOT; }
});

test('D19 今天的草稿要按会话逐个补，不能因为文件已存在就停', async () => {
  const root = tmp();
  const logFile = path.join(root, 'chat-events.jsonl');
  fs.writeFileSync(logFile, [
    incoming('conv:a', '在刷纯稚'), outgoing('conv:a', '记下了'),
    incoming('conv:b', '今天好累'), outgoing('conv:b', '早点睡'),
    incoming('conv:c', '第三个会话'),
  ].join('\n') + '\n', 'utf8');
  // 昨天先写成定稿，本轮就只会盯今天，调用次数才算得清。
  writeDayDigest({ root, day: '2026-12-11', data: { finalized: true, contacts: [] } });
  process.env.DOUYIN_WIKI_ROOT = root;
  try {
    let calls = 0;
    const svc = digestService(logFile, { summarize: async ({ name }) => { calls += 1; return { topics: [name], summary: 'x', degraded: false, usage: { totalTokens: 10 } }; } });
    const now = Date.parse('2026-12-12T23:00:00+08:00');
    await svc.maybeBuildDayDigest(null, { now });
    assert.equal(calls, 2, '第一轮只做两个会话');
    assert.equal(readDayDigest({ root, day }).contacts.filter(item => item.pending).length, 1, '剩一个排队');
    await svc.maybeBuildDayDigest(null, { now: now + 11 * 60_000 });
    assert.equal(calls, 3, '文件已经存在也要接着补，否则永远停在第一轮那两个');
    assert.ok(readDayDigest({ root, day }).contacts.every(item => item.summary), '第三轮之后应该全有摘要');
    await svc.maybeBuildDayDigest(null, { now: now + 22 * 60_000 });
    assert.equal(calls, 3, '草稿齐了之后不该再调模型');
  } finally { delete process.env.DOUYIN_WIKI_ROOT; }
});

test('D15 模型失败也写降级日报，知识库不留空目录', async () => {
  const root = tmp();
  const logFile = path.join(root, 'chat-events.jsonl');
  fs.writeFileSync(logFile, [incoming('conv:a', '在刷纯稚，萌马，飞雪'), outgoing('conv:a', '这几个我记下')].join('\n') + '\n', 'utf8');
  process.env.DOUYIN_WIKI_ROOT = root;
  try {
    const svc = digestService(logFile, { summarize: async () => { throw new Error('模型通道不可用'); } });
    const digest = await svc.buildDayDigest({ day });
    assert.equal(digest.degraded, true);
    assert.equal(digest.finalized, false, '降级不算定稿，等模型恢复后要重写成终稿');
    const contact = digest.contacts[0];
    assert.match(contact.summary, /对方：在刷纯稚，萌马，飞雪/, '降级摘要要保留最后几句原文');
    assert.ok(fs.existsSync(digestPaths(root, day).json));
  } finally { delete process.env.DOUYIN_WIKI_ROOT; }
});
