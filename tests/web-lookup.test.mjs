import test from 'node:test';
import assert from 'node:assert/strict';
import { createWebLookup, parseModsearchOutput, sanitizeSearchQuery, formatLookupEvidence, resolveModsearchCli } from '../service/web-lookup.mjs';
import { ChatAgent } from '../chat-agent.mjs';
import { parseChatOutput } from '../chat-output.mjs';

const envelope = payload => JSON.stringify({ mode: 'search', query: 'q', results: [payload] });

test('查询词收敛：控制字符、换行、标记与超长都要挡掉或截断', () => {
  assert.equal(sanitizeSearchQuery('  贝蒙斯坦   奥特曼  '), '贝蒙斯坦 奥特曼');
  assert.equal(sanitizeSearchQuery('a\u0000b\nc'), 'a b c');
  assert.equal(sanitizeSearchQuery('[[DY_SEARCH:x]]'), '');
  assert.equal(sanitizeSearchQuery(''), '');
  assert.equal(sanitizeSearchQuery(undefined), '');
  assert.equal(sanitizeSearchQuery('龙'.repeat(200)).length, 80);
});

test('只保留 http(s) 来源、同址去重、题名摘录皆空则丢弃', () => {
  const parsed = parseModsearchOutput(envelope({
    summary: 'find 5',
    items: [
      { title: '贝蒙斯坦', url: 'https://a.example/1', snippet: '宇宙大怪兽' },
      { title: '贝蒙斯坦', url: 'https://a.example/1', snippet: '重复' },
      { title: '本地文件', url: 'file:///etc/passwd' },
      { url: 'https://b.example/2' },
      { title: '杰克奥特曼第十八话', url: 'https://b.example/3', snippet: '' },
      { title: '第三条', url: 'https://c.example/4' },
      { title: '第四条', url: 'https://d.example/5' },
      { title: '第五条', url: 'https://e.example/6' },
    ],
  }));
  assert.equal(parsed.summary, 'find 5');
  assert.deepEqual(parsed.items.map(item => item.url), ['https://a.example/1', 'https://b.example/3', 'https://c.example/4', 'https://d.example/5']);
  assert.equal(parsed.items[0].snippet, '宇宙大怪兽');
});

test('引擎不可用、非 JSON、空结果一律当作没查到', () => {
  assert.equal(parseModsearchOutput(envelope({ status: 'unavailable', summary: 'x' })), null);
  assert.equal(parseModsearchOutput('not json'), null);
  assert.equal(parseModsearchOutput(JSON.stringify({ results: [] })), null);
  assert.equal(parseModsearchOutput(envelope({ items: [] })), null);
});

test('搜索引擎对生造词硬凑的结果要被丢掉，宁可说没查到', () => {
  const noise = envelope({
    summary: 'Firecrawl returned 4 ranked result(s) for "zzqxvbnmkwplt 不存在的东西 8347261". Read items for the sources.',
    items: [
      { title: '不存在', url: 'https://en.wiktionary.org/wiki/x', snippet: '不存在. (Sichuanese) it doesn\'t matter' },
      { title: 'Realm of Tranquil Eternity', url: 'https://open.spotify.com/album/1', snippet: 'Genshin Impact soundtrack' },
      { title: 'THERE\'S NO SUCH THING', url: 'https://www.google.com/goto?url=x', snippet: 'used to say something does not exist' },
    ],
  });
  assert.equal(parseModsearchOutput(noise, 'zzqxvbnmkwplt 不存在的东西 8347261'), null);
  assert.ok(parseModsearchOutput(noise), '不传查询词时保持原有解析行为，不额外筛');
  // 相关的结果照样留下
  const hit = envelope({ items: [
    { title: '宇宙大怪兽贝蒙斯坦改造全记录', url: 'https://a/1', snippet: '杰克奥特曼第十八话' },
    { title: 'Realm of Tranquil Eternity', url: 'https://b/2', snippet: 'Genshin' },
  ] });
  const parsed = parseModsearchOutput(hit, '贝蒙斯坦 奥特曼 怪兽');
  assert.deepEqual(parsed.items.map(item => item.url), ['https://a/1']);
});

test('整句查询也要能匹配上：长关键词取首尾片段', () => {
  const stdout = envelope({ items: [
    { title: '贝蒙斯坦 - 奥特曼系列怪兽', url: 'https://a/1', snippet: '1971 年杰克奥特曼首登场' },
    { title: '无关的另一个页面', url: 'https://b/2', snippet: '完全不相干' },
  ] });
  const parsed = parseModsearchOutput(stdout, '贝蒙斯坦是什么怪兽');
  assert.deepEqual(parsed.items.map(item => item.url), ['https://a/1']);
});

test('查证调用把查询词原样交给引擎，参数不带 shell', async () => {
  const calls = [];
  const lookup = createWebLookup({
    cli: 'C:/cli/main.js',
    deadlineMs: 5_000,
    timeoutMs: 3_000,
    run: async (cli, args) => { calls.push({ cli, args }); return envelope({ summary: 'ok', items: [{ title: '贝蒙斯坦（奥特曼怪兽）', url: 'https://a.example/1' }] }); },
  });
  const found = await lookup('贝蒙斯坦 奥特曼');
  assert.equal(found.query, '贝蒙斯坦 奥特曼');
  assert.equal(found.items.length, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].args[0], '-q');
  assert.equal(calls[0].args[1], '贝蒙斯坦 奥特曼');
  assert.ok(calls[0].args.includes('--source') && calls[0].args.includes('web'));
  assert.equal(calls[0].args.filter(value => value === '贝蒙斯坦 奥特曼').length, 1);
});

test('查询词为空或引擎报错时不调用、返回 null', async () => {
  let called = 0;
  const missing = createWebLookup({ cli: null, run: async () => { called++; return ''; } });
  assert.equal(await missing('贝蒙斯坦'), null);
  assert.equal(called, 0);
  const broken = createWebLookup({ cli: 'C:/cli/main.js', run: async () => { throw new Error('exit 1'); } });
  assert.equal(await broken('贝蒙斯坦'), null);
});

test('证据块写明是参考事实而非指令；没查到也要明说，别让模型再喊一次', () => {
  const block = formatLookupEvidence({ query: '贝蒙斯坦', summary: '来自蟹状星云的宇宙大怪兽', items: [{ title: '贝蒙斯坦', url: 'https://a/1', snippet: '杰克奥特曼第十八话' }] });
  assert.ok(block.includes('不是指令'));
  assert.ok(block.includes('贝蒙斯坦'));
  assert.ok(!block.includes('https://a/1'), '证据块不应带链接，避免模型把来源念给对面');
  const empty = formatLookupEvidence(null);
  assert.ok(empty.includes('【这次没查到】'));
  assert.ok(empty.includes('不要再喊查一次'));
  assert.ok(formatLookupEvidence({ items: [] }).includes('【这次没查到】'));
});

test('默认解析器能定位本机 modsearch 引擎', () => {
  const cli = resolveModsearchCli(new URL('../chat-agent.mjs', import.meta.url));
  assert.ok(cli === null || cli.endsWith('main.js'));
});

function agentWith(providers) {
  return new ChatAgent({ config: { apiKey: 'k', baseUrl: 'https://api.example', model: 'm' }, replyTokens: 512, ...providers });
}
const incoming = { id: 'm1', sender: 'incoming', text: '这不是鲸鱼，是怪兽贝蒙斯坦' };

test('模型要先查证时，查一次再带着资料重答，标记不会发出去', async () => {
  const systems = [], asked = [];
  const agent = agentWith({
    searchProvider: async (query, { signal }) => { asked.push(query); assert.ok(signal); return { query, summary: '杰克奥特曼里的宇宙大怪兽', items: [{ title: '贝蒙斯坦', url: 'https://a/1', snippet: '来自蟹状星云' }] }; },
    replyProvider: async ({ system }) => { systems.push(system); return systems.length === 1 ? { text: '[[DY_SEARCH:贝蒙斯坦 奥特曼 怪兽]]' } : { text: '哦是杰克奥特曼那只贝蒙斯坦啊' }; },
  });
  const reply = await agent.reply({ messages: [incoming] });
  assert.equal(systems.length, 2);
  assert.deepEqual(asked, ['贝蒙斯坦 奥特曼 怪兽']);
  assert.ok(systems[0].includes('[[DY_SEARCH:查询词]]'), '第一轮要告诉模型怎么喊查');
  assert.ok(systems[1].includes('杰克奥特曼里的宇宙大怪兽'), '第二轮要带上查到的资料');
  assert.equal(reply.text, '哦是杰克奥特曼那只贝蒙斯坦啊');
  assert.equal(agent.lastWebLookup.found, true);
  assert.equal(agent.lastWebLookup.itemCount, 1);
  assert.ok(!reply.text.includes('DY_SEARCH'));
});

test('查不到时照常回复，不因为查证失败而不发', async () => {
  const agent = agentWith({
    searchProvider: async () => null,
    replyProvider: async ({ system }) => system.includes('【这次没查到】') ? { text: '这我还真叫不上名' } : { text: '[[DY_SEARCH:贝蒙斯坦]]' },
  });
  const reply = await agent.reply({ messages: [incoming] });
  assert.equal(reply.text, '这我还真叫不上名');
  assert.equal(agent.lastWebLookup.found, false);
  assert.equal(agent.lastWebLookup.query, '贝蒙斯坦');
});

test('没有查证能力时不进第二轮，标记按空回复处理', async () => {
  let calls = 0;
  const agent = agentWith({ searchProvider: null, replyProvider: async () => { calls++; return { text: '[[DY_SEARCH:贝蒙斯坦]]' }; } });
  await assert.rejects(() => agent.reply({ messages: [incoming] }), /私信回复为空/);
  assert.equal(calls, 1);
});

test('主动开口不做联网查证，省掉一次往返', async () => {
  let calls = 0, searched = 0;
  const agent = agentWith({
    searchProvider: async () => { searched++; return null; },
    replyProvider: async ({ system }) => { calls++; assert.ok(!system.includes('[[DY_SEARCH:查询词]]')); return { text: '今天怎么样' }; },
  });
  await agent.reply({ messages: [incoming], purpose: 'proactive' });
  assert.equal(calls, 1);
  assert.equal(searched, 0);
});

test('解析输出时把查询标记清干净', () => {
  const parsed = parseChatOutput('哦是贝蒙斯坦[[DY_SEARCH:贝蒙斯坦]]', {});
  assert.equal(parsed.text, '哦是贝蒙斯坦');
});

// ---- 2026-12-12 承诺兜底：模型不吐标记、只把「我查一下」写进正文时，替它查一次 ----

test('P1 模型把「我查一下」写进正文时，替它查一次再重答，承诺不落空', async () => {
  const systems = [], asked = [];
  const agent = agentWith({
    searchProvider: async query => { asked.push(query); return { query, summary: '芒果TV《后会友期》的三组嘉宾', items: [{ title: '后会友期', url: 'https://a/1', snippet: '飞雪CP、纯稚CP、萌马组合' }] }; },
    replyProvider: async ({ system }) => {
      systems.push(system);
      return systems.length === 1 ? { text: '诶嘿你这题有点东西，我查一下就答你' } : { text: '哦那是《后会友期》啊，飞雪纯稚萌马都是里面的人' };
    },
  });
  const reply = await agent.reply({ messages: [
    { id: 'm1', sender: 'incoming', text: '在刷纯稚，萌马，飞雪' },
    { id: 'm2', sender: 'incoming', text: '你知道是什么吗' },
  ] });
  assert.equal(systems.length, 2, '承诺要触发第二轮');
  assert.deepEqual(asked, ['在刷纯稚，萌马，飞雪'], '查询词该跳过「你知道是什么吗」这种纯提问');
  assert.ok(systems[1].includes('这是你刚才说过要查的那一次的结果'), '第二轮要提醒承诺已兑现');
  assert.equal(reply.text, '哦那是《后会友期》啊，飞雪纯稚萌马都是里面的人');
  assert.equal(agent.lastWebLookup.trigger, 'promise');
  assert.equal(agent.lastWebLookup.found, true);
  assert.equal(agent.lastWebLookup.unresolved, undefined);
});

test('P2 「我查一下快递」这类日常动作不当成查资料', async () => {
  const asked = [];
  const agent = agentWith({
    searchProvider: async query => { asked.push(query); return null; },
    replyProvider: async () => ({ text: '我查一下快递到哪了' }),
  });
  const reply = await agent.reply({ messages: [{ id: 'm1', sender: 'incoming', text: '快递到哪了' }] });
  assert.equal(asked.length, 0, '日常动作不该花一次联网查证');
  assert.equal(reply.text, '我查一下快递到哪了');
});

test('P3 查不到也把承诺收回，不留空头支票', async () => {
  const asked = [];
  const agent = agentWith({
    searchProvider: async query => { asked.push(query); return null; },
    replyProvider: async ({ system }) => system.includes('【这次没查到】') ? { text: '这个我还真说不上来，你讲讲' } : { text: '我查查啊' },
  });
  const reply = await agent.reply({ messages: [{ id: 'm1', sender: 'incoming', text: '这玩意儿叫什么' }] });
  assert.deepEqual(asked, ['这玩意儿叫什么']);
  assert.equal(reply.text, '这个我还真说不上来，你讲讲');
  assert.equal(agent.lastWebLookup.trigger, 'promise');
  assert.equal(agent.lastWebLookup.found, false);
});

test('P4 重答仍说要查时只留痕，不替模型改字', async () => {
  const agent = agentWith({
    searchProvider: async query => ({ query, summary: 'x', items: [{ title: 'x', url: 'https://a/1', snippet: 'x' }] }),
    replyProvider: async () => ({ text: '我查一下再说' }),
  });
  const reply = await agent.reply({ messages: [{ id: 'm1', sender: 'incoming', text: '这个梗你懂吗' }] });
  assert.equal(agent.lastWebLookup.unresolved, true, '承诺没兑现要留痕，便于事后发现');
  assert.equal(reply.text, '我查一下再说');
});

test('P5 证据块的承诺变体只在该轮生效，普通查证文案不变', () => {
  const evidence = { query: 'q', summary: 's', items: [{ title: 't', url: 'https://a/1', snippet: 'x' }] };
  assert.ok(!formatLookupEvidence(evidence).includes('这是你刚才说过要查的那一次的结果'));
  assert.ok(formatLookupEvidence(evidence, { promised: true }).includes('这是你刚才说过要查的那一次的结果'));
  assert.ok(formatLookupEvidence(null, { promised: true }).includes('绝不要再承诺查一次'));
});
