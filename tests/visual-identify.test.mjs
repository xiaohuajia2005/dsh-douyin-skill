// ============================================================
// 画面核对（2026-11-29）
//
// 背景：私信回复原先只靠模型自觉喊 [[DY_SEARCH]]，实测把《崩坏：星穹铁道》的昔涟
// 说成《原神》八重神子，还用「图片内容 识别」这种查询词搜过一次。
// 现在改成：识别遍（窄提示词）→ 候选逐个检索 → 只有检索结果里真出现这个名字才允许点名。
//
// 这组测试锁住三件事：
//   V1 解析与裁剪：脏输出宁可丢弃，也不要把半截名字送进提示词；
//   V2 核实口径：「查到了东西」不等于「查到了它」，名字必须出现在标题或摘录里；
//   V3 接线与降级：有图才识别、缓存命中不重复调用、失败一律不阻断回复。
//   V4 表情包语用（2026-12-14）：表情只表示语气，不跑识别、不注入点名规则。
//   V5 点明才聊（2026-12-14）：对方没让看、没问图的照片，同样不跑识别，资料里标记为陪衬。
// ============================================================
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  VISUAL_LIMITS, parseIdentifyOutput, visualFrameKey, pickCandidateQueries, verifyCandidates, buildVisualDossier,
} from '../agent/visual-dossier.mjs';
import { createVisualCache } from '../service/visual-cache.mjs';
import { buildChatPrompt } from '../agent/prompts.mjs';
import { ChatAgent } from '../chat-agent.mjs';

const frame = (seed = 'alpha') => ({ mimeType: 'image/jpeg', data: Buffer.from(seed).toString('base64') });
const message = (id, text = '这个你认得吗') => ({ id, sender: 'incoming', text, media: { type: 'image', images: [], understandingScope: 'single-message-image-resource' } });
const observation = (id, seed = 'alpha') => ({ messageId: id, media: { type: 'image' }, understandingScope: 'single-message-image-resource', frames: [frame(seed)] });
// 皖江哈士奇 11-06 的真实形状：一句「你好呀」后面跟一个表情，媒体类型是 emoji。
const emojiMessage = (id, text = '你好呀') => ({ id, sender: 'incoming', text, media: { type: 'emoji', inline: true, label: null, understandingScope: 'single-message-image' } });
const emojiObservation = (id, seed = 'emoji') => ({ messageId: id, media: { type: 'emoji' }, understandingScope: 'single-message-image', frames: [frame(seed)] });

function agentWith({ identify, reply, search, visualCache } = {}) {
  const calls = [];
  const agent = new ChatAgent({
    config: { apiKey: 'k', baseUrl: 'https://api.example', model: 'm' },
    replyTokens: 512,
    visualCache: visualCache ?? null,
    searchProvider: search === null ? null : async (query, { signal } = {}) => {
      calls.push({ query, hasSignal: Boolean(signal) });
      return search ? search(query) : null;
    },
    replyProvider: async ({ system, messages, maxTokens }) => {
      calls.push({ system, messages, maxTokens });
      if (maxTokens === VISUAL_LIMITS.identifyTokens) return { text: typeof identify === 'function' ? identify() : (identify ?? '{"see":"粉发角色","text":"","candidates":[]}') };
      return { text: typeof reply === 'function' ? reply(system) : (reply ?? '这我还真说不准') };
    },
  });
  return { agent, calls };
}

test('V1 识别输出：剥代码块、裁剪长度、按把握排序、同名去重', () => {
  const parsed = parseIdentifyOutput('```json\n{"see":"  一个粉发少女  ","text":"hello","candidates":[{"name":"乙","work":"作B","confidence":0.2},{"name":"甲","work":"作A","confidence":0.9},{"name":"甲","work":"重复","confidence":0.8}]}\n```');
  assert.equal(parsed.see, '一个粉发少女');
  assert.equal(parsed.text, 'hello');
  assert.deepEqual(parsed.candidates.map(item => item.name), ['甲', '乙']);
  assert.equal(parsed.candidates[0].confidence, 0.9);
});

test('V1 识别输出：脏数据一律丢弃，不把半截名字送进提示词', () => {
  assert.equal(parseIdentifyOutput('我看不出来'), null);
  assert.equal(parseIdentifyOutput('{"see":""}'), null);
  const parsed = parseIdentifyOutput(JSON.stringify({
    see: '画面', text: '', candidates: [
      { name: '正常名字', work: '作品', confidence: 0.7 },
      { name: '带标记[[DY_SEARCH:x]]', work: '', confidence: 0.9 },
      { name: '换行\n名字', work: '', confidence: 0.9 },
      { name: '不知道', work: '', confidence: 0.9 },
      { name: '第四个', work: '', confidence: 0.1 },
    ],
  }));
  assert.deepEqual(parsed.candidates.map(item => item.name).filter(name => name.startsWith('正常') || name.startsWith('第四')), ['正常名字', '第四个']);
  assert.ok(!parsed.candidates.some(item => item.name.includes('[[')), '内部标记要被丢弃');
  assert.ok(parsed.candidates.length <= VISUAL_LIMITS.maxCandidates);
  assert.ok([...parsed.see].length <= VISUAL_LIMITS.seeChars);
});

test('V1 查询词最多两条、带作品名、不超过长度上限', () => {
  const queries = pickCandidateQueries({ candidates: [
    { name: '甲', work: '作A', confidence: 0.9 },
    { name: '乙', work: '', confidence: 0.8 },
    { name: '丙', work: '作C', confidence: 0.7 },
  ] });
  assert.deepEqual(queries, ['甲 作A', '乙']);
  const long = pickCandidateQueries({ candidates: [{ name: '名'.repeat(39), work: '作'.repeat(39), confidence: 1 }] });
  assert.ok([...long[0]].length <= VISUAL_LIMITS.queryChars);
});

test('V1 查询词：把握不足（<0.5）的候选不查，避免把眼熟的名字送上网核实', () => {
  const queries = pickCandidateQueries({ candidates: [
    { name: '哥莫拉', work: '奥特曼', confidence: 0.3 },
    { name: '贝蒙斯坦', work: '泰罗奥特曼', confidence: 0.8 },
  ] });
  assert.deepEqual(queries, ['贝蒙斯坦 泰罗奥特曼']);
});

test('V2 核实：名字必须出现在标题或摘录里，只有 summary 不算', () => {
  const dossier = { candidates: [{ name: '昔涟', work: '崩坏：星穹铁道', confidence: 0.9 }, { name: '八重神子', work: '', confidence: 0.4 }] };
  const hits = [
    { query: '昔涟 崩坏：星穹铁道', result: { summary: '查到了', items: [{ title: '昔涟 - 星穹铁道WIKI', snippet: '来自崩坏：星穹铁道' }] } },
    { query: '八重神子', result: { summary: '八重神子 原神', items: [{ title: '雷电将军', snippet: '稻妻' }] } },
  ];
  const checked = verifyCandidates(dossier, hits);
  assert.deepEqual(checked.verified.map(item => item.name), ['昔涟']);
  assert.equal(checked.verified[0].sources, 1);
  assert.deepEqual(checked.unverified, ['八重神子']);
});

test('V2 核实：检索为空/报错时全部 unverified，不凭印象放行', () => {
  const dossier = { candidates: [{ name: '昔涟', work: '', confidence: 0.9 }] };
  assert.deepEqual(verifyCandidates(dossier, []), { verified: [], unverified: ['昔涟'] });
  assert.deepEqual(verifyCandidates(dossier, [{ query: '昔涟', result: null }]), { verified: [], unverified: ['昔涟'] });
});

test('V2 缓存键：同帧稳定、不同帧不同、无帧为空', () => {
  const a = visualFrameKey([frame('a')]), b = visualFrameKey([frame('a')]), c = visualFrameKey([frame('b')]);
  assert.match(a, /^[a-f0-9]{64}$/);
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.equal(visualFrameKey([]), '');
});

test('V3 有图：识别一遍、检索命中后把 verified 名单交给回复模型', async () => {
  const { agent, calls } = agentWith({
    identify: JSON.stringify({ see: '粉发少女，紫色光效', text: '', candidates: [{ name: '昔涟', work: '崩坏：星穹铁道', confidence: 0.9 }] }),
    reply: system => system.includes('昔涟') ? '这不昔涟吗' : '认不出',
    search: () => ({ summary: '', items: [{ title: '昔涟 - 星穹铁道WIKI', snippet: '崩坏：星穹铁道角色' }] }),
  });
  const reply = await agent.reply({ messages: [message('m1')], mediaObservations: [observation('m1')] });
  assert.equal(reply.text, '这不昔涟吗');
  const identifyCall = calls.find(item => item.maxTokens === VISUAL_LIMITS.identifyTokens);
  const replyCall = calls.find(item => item.maxTokens === 512);
  assert.ok(identifyCall, '应先跑一次识别遍');
  assert.ok(identifyCall.messages[0].content.some(part => part.type === 'image_url'), '识别遍要带上真实画面');
  assert.ok(replyCall.system.includes('【画面核对】'));
  assert.ok(replyCall.system.includes('"verified":[{"name":"昔涟"'));
  assert.equal(agent.lastVisualIdentify.ok, true);
  assert.deepEqual(agent.lastVisualIdentify.verified, ['昔涟']);
});

test('V3 有图但没查实：规则块里 verified 为空，明确禁止点名', async () => {
  const { agent, calls } = agentWith({
    identify: JSON.stringify({ see: '粉发少女', text: '', candidates: [{ name: '八重神子', work: '原神', confidence: 0.6 }] }),
    search: () => null,
  });
  await agent.reply({ messages: [message('m1')], mediaObservations: [observation('m1')] });
  const replyCall = calls.find(item => item.maxTokens === 512);
  assert.ok(replyCall.system.includes('"verified":[]'));
  assert.ok(!replyCall.system.includes('八重神子'), '未核实候选名不交给模型，避免它照念');
  assert.ok(replyCall.system.includes('"unverifiedCount":1'));
  assert.ok(replyCall.system.includes('一个字都不许说'));
  assert.deepEqual(agent.lastVisualIdentify.verified, []);
  assert.deepEqual(agent.lastVisualIdentify.unverified, ['八重神子']);
});

test('V3 识别失败：降级成没认出来，回复照常发', async () => {
  const { agent, calls } = agentWith({ identify: '我不知道', reply: '这是啥呀' });
  const reply = await agent.reply({ messages: [message('m1')], mediaObservations: [observation('m1')] });
  assert.equal(reply.text, '这是啥呀');
  assert.equal(agent.lastVisualIdentify.ok, false);
  assert.equal(agent.lastVisualIdentify.code, 'IDENTIFY_UNPARSED');
  assert.equal(calls.filter(item => item.maxTokens === VISUAL_LIMITS.identifyTokens).length, 1);
  assert.equal(calls.filter(item => item.maxTokens === 512).length, 1);
});

test('V3 识别抛错（模型不支持图像/超时）：不阻断，也不重试', async () => {
  const agent = new ChatAgent({
    config: { apiKey: 'k', baseUrl: 'https://api.example', model: 'm' },
    searchProvider: null,
    replyProvider: async ({ maxTokens }) => {
      if (maxTokens === VISUAL_LIMITS.identifyTokens) throw new Error('当前 DSH 模型不能接收实际画面');
      return { text: '看不清诶' };
    },
  });
  const reply = await agent.reply({ messages: [message('m1')], mediaObservations: [observation('m1')] });
  assert.equal(reply.text, '看不清诶');
  assert.equal(agent.lastVisualIdentify.ok, false);
  assert.equal(agent.lastVisualIdentify.code, 'IDENTIFY_FAILED');
  assert.ok(agent.lastVisualIdentify.message.includes('不能接收实际画面'));
});

test('V3 没有画面帧：一次模型调用都不多花', async () => {
  const { agent, calls } = agentWith({ reply: '嗯嗯' });
  await agent.reply({ messages: [message('m1')], mediaObservations: [] });
  assert.equal(calls.length, 1);
  assert.equal(agent.lastVisualIdentify, null);
});

test('V3 主动开口/群视频观察不做画面核对', async () => {
  for (const purpose of ['proactive', 'group-video-observation']) {
    const { agent, calls } = agentWith({ reply: purpose === 'proactive' ? '在干嘛' : '{"action":"stop","note":"看够了"}' });
    await agent.reply({ messages: [{ id: 'm1', sender: 'incoming', text: '在吗' }], mediaObservations: [observation('m1')], purpose });
    assert.equal(calls.length, 1, `${purpose} 不应触发识别遍`);
    assert.equal(agent.lastVisualIdentify, null);
  }
});

test('V3 缓存命中：第二次不再识别、不再检索', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-visual-'));
  try {
    const cache = createVisualCache(path.join(dir, 'visual-identify.json'));
    let identified = 0, searched = 0;
    const { agent, calls } = agentWith({
      visualCache: cache,
      identify: () => { identified += 1; return JSON.stringify({ see: '粉发少女', text: '', candidates: [{ name: '昔涟', work: '崩坏：星穹铁道', confidence: 0.9 }] }); },
      search: () => { searched += 1; return null; },
      reply: '嗯',
    });
    await agent.reply({ messages: [message('m1')], mediaObservations: [observation('m1')] });
    await agent.reply({ messages: [message('m1')], mediaObservations: [observation('m1')] });
    assert.equal(identified, 1);
    assert.equal(searched, 1);
    assert.equal(agent.lastVisualIdentify.cached, true);
    assert.equal(calls.filter(item => item.maxTokens === 512).length, 2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('V3 缓存文件：TTL 过期、条数上限、坏文件不抛错', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-visual-cache-'));
  try {
    const file = path.join(dir, 'cache.json');
    let clock = 1_000_000;
    const cache = createVisualCache(file, { max: 2, ttlDays: 1, now: () => clock });
    const key = seed => Buffer.from(seed).toString('hex').padEnd(64, '0').slice(0, 64);
    cache.set(key('a'), { see: 'A' });
    cache.set(key('b'), { see: 'B' });
    assert.equal(cache.get(key('a')).see, 'A');
    clock += 25 * 60 * 60 * 1000;
    assert.equal(cache.get(key('a')), null, '超过 1 天应过期');
    cache.set(key('c'), { see: 'C' });
    cache.set(key('d'), { see: 'D' });
    assert.ok(cache.size() <= 2, `条数应被压到上限内，实际 ${cache.size()}`);
    writeFileSync(file, '{坏文件');
    assert.equal(cache.get(key('c')), null);
    cache.set(key('e'), { see: 'E' });
    assert.equal(cache.get(key('e')).see, 'E');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('V3 dossier 结构：只带能核对的部分，不带链接与原文', () => {
  const payload = buildVisualDossier(
    { see: '画面', text: '字', candidates: [{ name: '甲', work: '作' }] },
    { verified: [{ name: '甲', work: '作', sources: 2 }], unverified: ['乙'] },
  );
  assert.deepEqual(payload, { see: '画面', text: '字', verified: [{ name: '甲', work: '作', sources: 2 }], unverified: ['乙'] });
  assert.ok(!JSON.stringify(payload).includes('http'));
});

// ---- V4 表情包语用（2026-12-14）----
// 病史：对方发一句「你好呀」带个表情，回复是「你好呀，哈士奇，这表情包挺有灵性的」。
// 两层原因都在这里锁住：① 表情不该触发"认出专名"的识别遍；② 提示词要说明表情是语气、不是话题。

test('V4 只发表情：不跑识别遍、不注入画面核对规则，只接语气', async () => {
  const { agent, calls } = agentWith({ reply: '你好呀' });
  const reply = await agent.reply({ messages: [emojiMessage('m1')], mediaObservations: [emojiObservation('m1')] });
  assert.equal(reply.text, '你好呀');
  assert.equal(calls.length, 1, '表情包不应多花一次识别调用');
  assert.ok(!calls[0].system.includes('【画面核对】'), '不能把"要叫出名字"的规则递给回复模型');
  assert.equal(agent.lastVisualIdentify, null);
});

test('V4 表情与照片同轮：只核对照片，表情帧不进识别遍', async () => {
  const { agent, calls } = agentWith({
    identify: JSON.stringify({ see: '粉发少女', text: '', candidates: [{ name: '昔涟', work: '崩坏：星穹铁道', confidence: 0.9 }] }),
    search: () => ({ summary: '', items: [{ title: '昔涟 - 崩坏：星穹铁道WIKI', snippet: '崩坏：星穹铁道角色' }] }),
    reply: '哦哦看到了',
  });
  await agent.reply({
    messages: [emojiMessage('m1'), message('m2')],
    mediaObservations: [emojiObservation('m1', 'e1'), observation('m2', 'photo')],
  });
  const identifyCall = calls.find(item => item.maxTokens === VISUAL_LIMITS.identifyTokens);
  assert.ok(identifyCall, '照片仍要核对专名');
  const images = identifyCall.messages[0].content.filter(part => part.type === 'image_url');
  assert.equal(images.length, 1, '只把照片送进识别遍，表情帧不参与');
  const replyCall = calls.find(item => item.maxTokens === 512);
  assert.ok(replyCall.system.includes('【画面核对】'));
});

test('V4 聊天提示词写明：图要不要聊，看对方有没有点明', () => {
  const prompt = buildChatPrompt();
  assert.ok(prompt.includes('图要不要聊，看对方有没有点明'));
  assert.ok(prompt.includes('不要点评、不要描述画面、不要夸图、不要问图'), '要明确禁止把图当对象点评');
  assert.ok(prompt.includes('就就着画面回应'), '对方让看时仍要能聊图，不能一刀切成不聊');
});

test('V6 表情轮：资料里带它在对话里的作用，系统里带"跟人不跟图"的硬规则', async () => {
  const { agent, calls } = agentWith({ reply: '哈哈行' });
  await agent.reply({ messages: [emojiMessage('m1')], mediaObservations: [emojiObservation('m1')] });
  assert.ok(calls[0].system.includes('跟人不跟图'), '硬规则要进本轮 system');
  assert.ok(calls[0].system.includes('图的细节最多顺带一句'));
  const mediaPart = calls[0].messages.find(item => Array.isArray(item.content)).content
    .find(item => typeof item.text === 'string' && item.text.includes('"messageId"'));
  assert.ok(mediaPart.text.includes('"emojiReading"'), '表情包要给作用，不只给画面');
  assert.ok(mediaPart.text.includes('"carry"'), '要带接话该往哪儿落的说明');
  assert.ok(!mediaPart.text.includes('"角色"'), '不能把作用写成要点名的专名');
});

test('V5 没点明让看的照片：不跑识别遍，资料里标明只是陪衬', async () => {
  const { agent, calls } = agentWith({ reply: '早点睡吧' });
  const tired = { id: 'm1', sender: 'incoming', text: '今天好累', media: { type: 'image', images: [], understandingScope: 'single-message-image-resource' } };
  const reply = await agent.reply({ messages: [tired], mediaObservations: [observation('m1')] });
  assert.equal(reply.text, '早点睡吧');
  assert.equal(calls.length, 1, '对方没让看，就不该多花一次识别调用');
  assert.equal(agent.lastVisualIdentify, null);
  assert.ok(!calls[0].system.includes('【画面核对】'), '不注入"要叫出名字"的规则');
  const mediaPart = calls[0].messages.find(item => Array.isArray(item.content)).content
    .find(item => typeof item.text === 'string' && item.text.includes('"messageId"'));
  assert.ok(mediaPart.text.includes('"focus":"ambient"'), '资料里要标明这张图不是话题');
  assert.ok(mediaPart.text.includes('不是本轮要聊的东西'), '要给出"接着对方说的事"的处理口径');
});
