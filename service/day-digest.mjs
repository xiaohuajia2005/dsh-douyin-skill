import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// 2026-12-12：给「记不得昨天聊了什么」补一层按天的对话日报。
// 短期上下文只有 20~30 条（高频好友一天几十轮，昨天必然被挤出窗口），记忆星图只抽命题式
// facts，两样都答不了「昨天我们聊了啥」。这里把每天的对话压成一份日报，落到知识库，
// 既能注入回复上下文，也能直接打开查阅。
//
// 知识库口径与 douyin_comment_read 一致（DOUYIN_WIKI_ROOT / ~/.dsh/douyin-wiki），但**不**
// import comment-read.mjs：那是另一个功能的文件，日报不该跟着它一起发不出去。
export const DAY_DIGEST_PROTOCOL = 'douyin-day-digest-v1';
const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const SENSITIVE = /密码|验证码|身份证|银行卡|住址|手机号|微信号|收款码|转账|病历|诊断|门牌/;
// 12-12 之前的回复偶尔把上下文里的时间前缀照抄进正文（「[今天 21:04] 扭胯那下确实带感」），
// 日报会原样吃进去。这里只剥行首标记，正文中间提到几点几分不动。
const TIME_MARK = /^\[(?:\d{1,2}-\d{1,2}|今天|昨天)\s*\d{1,2}:\d{2}\]\s*/u;
const PLACEHOLDER_TITLE = /^未识别的消息附件$/u;
const MAX_LINE = 160;
const MAX_LINES_PER_CONTACT = 80;

export function digestRoot(explicit) {
  const root = explicit || process.env.DOUYIN_WIKI_ROOT || path.join(os.homedir(), '.dsh', 'douyin-wiki');
  return path.resolve(String(root));
}

const formatter = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' });

export function digestDay(value = Date.now()) {
  return formatter.format(new Date(value));
}

// 光看正则会把 2026-12-32 也放进来，后面按路径拼目录就落到不存在的日子上。
function isValidDay(value) {
  const day = String(value || '');
  if (!DAY_PATTERN.test(day) || day.startsWith('0000-')) return false;
  const parsed = Date.parse(`${day}T12:00:00Z`);
  return Number.isFinite(parsed) && new Date(parsed).toISOString().slice(0, 10) === day;
}

export function digestPaths(root, day) {
  if (!isValidDay(day)) throw new Error('日报日期必须是有效的 YYYY-MM-DD。');
  const [year, month, date] = day.split('-');
  const base = path.join(digestRoot(root), 'digest', year, month);
  return { base, json: path.join(base, `${date}.json`), markdown: path.join(base, `${date}.md`), day };
}

export function sanitizeDigestText(value, maximum = MAX_LINE) {
  const text = String(value ?? '').replace(TIME_MARK, '').replace(/[\u0000-\u001f\u007f]/gu, ' ').replace(/\s+/gu, ' ').trim();
  if (!text || SENSITIVE.test(text)) return '';
  return text.slice(0, maximum);
}

// chat-events.jsonl 一天几十万行、平时已有 40MB；只读尾部一段就够覆盖当天。
export function readTailLines(file, maxBytes = 16 * 1024 * 1024) {
  let descriptor;
  try { descriptor = fs.openSync(file, 'r'); } catch { return []; }
  try {
    const size = fs.fstatSync(descriptor).size;
    const length = Math.min(size, Math.max(1, maxBytes));
    const buffer = Buffer.alloc(length);
    fs.readSync(descriptor, buffer, 0, length, size - length);
    const text = buffer.toString('utf8');
    const lines = text.split('\n');
    if (size > length) lines.shift();
    return lines.filter(Boolean);
  } finally { fs.closeSync(descriptor); }
}

// 从 chat-events.jsonl 的行里还原当天每个会话的往来。事件顺序就是时间顺序，不再排序。
export function collectDayTranscript(lines, { day, maxPerContact = MAX_LINES_PER_CONTACT } = {}) {
  if (!isValidDay(day)) throw new Error('日报日期必须是有效的 YYYY-MM-DD。');
  const contacts = new Map();
  const ensure = id => {
    if (typeof id !== 'string' || !id) return null;
    let record = contacts.get(id);
    if (!record) contacts.set(id, record = { id, lines: [], incoming: 0, outgoing: 0, titles: [] });
    return record;
  };
  const push = (record, item) => {
    if (!record || !item.text) return;
    if (record.lines.length < maxPerContact) record.lines.push(item);
  };
  for (const raw of Array.isArray(lines) ? lines : []) {
    if (typeof raw !== 'string' || !raw) continue;
    let event;
    try { event = JSON.parse(raw); } catch { continue; }
    if (!event || event.day !== day) continue;
    const record = ensure(event.recipientId);
    if (!record) continue;
    if (event.type === 'message.received' && Array.isArray(event.messages)) {
      for (const message of event.messages) {
        if (message?.sender !== 'incoming') continue;
        const text = sanitizeDigestText(message.text || message.media?.summary || '');
        const title = sanitizeDigestText(message.media?.title || message.media?.label || '', 40);
        if (title && !PLACEHOLDER_TITLE.test(title) && !record.titles.includes(title)) record.titles.push(title);
        if (!text) continue;
        record.incoming += 1;
        push(record, { at: event.localAt || event.at || '', from: '对方', text });
      }
    } else if (event.type === 'reply.sent') {
      const text = sanitizeDigestText(event.text || '');
      if (!text) continue;
      record.outgoing += 1;
      push(record, { at: event.localAt || event.at || '', from: '我', text });
    } else if (event.type === 'reply.emoji_sent') {
      record.outgoing += 1;
      push(record, { at: event.localAt || event.at || '', from: '我', text: '[表情]' });
    }
  }
  return [...contacts.values()].filter(record => record.lines.length > 0);
}

// 模型不可用时也要留一份能看的日报：摘对方最后三句、我最后两句，不编造。
export function fallbackSummary(lines, maximum = 300) {
  const list = Array.isArray(lines) ? lines : [];
  const incoming = list.filter(item => item?.from === '对方').slice(-3);
  const outgoing = list.filter(item => item?.from === '我').slice(-2);
  const merged = [...incoming, ...outgoing]
    .filter(item => item?.text && item.text !== '[表情]')
    .map(item => `${item.from}：${sanitizeDigestText(item.text, 40)}`)
    .filter(item => !item.endsWith('：'))
    .join('；');
  return merged.slice(0, maximum);
}

export function buildDayDigestPrompts({ name, day, lines } = {}) {
  const history = (Array.isArray(lines) ? lines : []).slice(-MAX_LINES_PER_CONTACT)
    .map(item => `${item.from}：${item.text}`).join('\n');
  const system = [
    '你是私信对话的记录整理员，只把已有对话整理成给「我」自己回看的一天日报。',
    '只写对话里确实出现过的内容：不推测动机、不补背景、不评价对方、不写建议。',
    '人名、作品名、地名、梗名保留原词，不要替换成同义词。',
    '不输出联系方式、住址、证件、转账等敏感信息。',
    '只输出一个 JSON 对象，不要代码块、不要解释。',
  ].join('');
  const user = [
    `日期：${day}；对话对象：${name || '好友'}（「对方」是好友，「我」是本助手）。`,
    '按下面的对话整理，输出字段：',
    '{"topics":["3 到 6 条话题，每条不超过 16 字"],"mood":"一句氛围，不超过 12 字","promises":["双方明确答应过的事，没有就空数组"],"followups":["对方明显在等回应或没聊完的事，没有就空数组"],"summary":"按对话顺序写 60 到 120 字的事实摘要"}',
    '对话：',
    history || '（空）',
  ].join('\n');
  return { system, user };
}

const cleanList = (items, limit, size) => (Array.isArray(items) ? items : [])
  .map(item => sanitizeDigestText(typeof item === 'string' ? item : item?.text, size))
  .filter(Boolean).slice(0, limit);

export function normalizeDigestReply(reply, lines, { degraded = false } = {}) {
  const topics = cleanList(reply?.topics, 6, 24);
  const summary = sanitizeDigestText(reply?.summary, 220) || fallbackSummary(lines);
  return {
    topics,
    mood: sanitizeDigestText(reply?.mood, 20),
    promises: cleanList(reply?.promises, 4, 60),
    followups: cleanList(reply?.followups, 4, 60),
    summary,
    degraded: degraded === true || !topics.length,
  };
}

export function renderDigestMarkdown(digest) {
  const contacts = Array.isArray(digest?.contacts) ? digest.contacts : [];
  const totalIn = contacts.reduce((sum, item) => sum + (Number(item.incoming) || 0), 0);
  const totalOut = contacts.reduce((sum, item) => sum + (Number(item.outgoing) || 0), 0);
  const pending = contacts.filter(item => item.pending === true).length;
  const lines = [
    `# 抖音私信日报 · ${digest?.day || ''}`,
    '',
    `> 共 ${contacts.length} 个会话，收到 ${totalIn} 条，回复 ${totalOut} 条。生成于 ${(digest?.generatedAt || '').replace('T', ' ').slice(0, 16)}${digest?.degraded ? '（模型不可用，仅保留末尾几句）' : ''}${pending ? `（还有 ${pending} 个会话排队，下一轮补齐）` : ''}。`,
  ];
  for (const contact of contacts) {
    lines.push('', `## ${contact.name || contact.key}`, '', `收到 ${contact.incoming || 0} 条 / 回复 ${contact.outgoing || 0} 条`, '');
    if (contact.topics?.length) lines.push(`- 话题：${contact.topics.join('、')}`);
    if (contact.mood) lines.push(`- 氛围：${contact.mood}`);
    if (contact.promises?.length) lines.push(`- 约定：${contact.promises.join('；')}`);
    if (contact.followups?.length) lines.push(`- 待跟进：${contact.followups.join('；')}`);
    if (contact.summary) lines.push('', contact.summary);
    else if (contact.pending) lines.push('', '（本轮额度用完，下一轮补齐）');
  }
  if (!contacts.length) lines.push('', '今天没有可整理的对话。');
  return `${lines.join('\n')}\n`;
}

function writeAtomic(target, content) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const temporary = `${target}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(temporary, content, { mode: 0o600, encoding: 'utf8' });
  fs.renameSync(temporary, target);
}

export function writeDayDigest({ root, day, data, now = Date.now() } = {}) {
  const paths = digestPaths(root, day);
  const digest = {
    version: 1,
    protocol: DAY_DIGEST_PROTOCOL,
    day,
    generatedAt: new Date(now).toISOString(),
    finalized: data?.finalized === true,
    degraded: data?.degraded === true,
    contacts: (Array.isArray(data?.contacts) ? data.contacts : []).map(contact => ({
      key: contact.key,
      name: contact.name || '',
      incoming: Number(contact.incoming) || 0,
      outgoing: Number(contact.outgoing) || 0,
      topics: cleanList(contact.topics, 6, 24),
      mood: sanitizeDigestText(contact.mood, 20),
      promises: cleanList(contact.promises, 4, 60),
      followups: cleanList(contact.followups, 4, 60),
      summary: sanitizeDigestText(contact.summary, 220),
      degraded: contact.degraded === true,
      pending: contact.pending === true,
    })),
  };
  writeAtomic(paths.json, `${JSON.stringify(digest, null, 2)}\n`);
  writeAtomic(paths.markdown, renderDigestMarkdown(digest));
  try { writeDigestIndex(digestRoot(root)); } catch { /* 索引写不进去不影响当天的日报 */ }
  return digest;
}

// 知识库首页放一份索引，按日期倒序列出所有日报，不用记路径也能翻。
function writeDigestIndex(root) {
  const entries = [];
  const digestDirectory = path.join(root, 'digest');
  for (const year of fs.readdirSync(digestDirectory).filter(name => /^\d{4}$/.test(name)).sort().reverse().slice(0, 3)) {
    const yearDirectory = path.join(digestDirectory, year);
    for (const month of fs.readdirSync(yearDirectory).filter(name => /^\d{2}$/.test(name)).sort().reverse()) {
      for (const file of fs.readdirSync(path.join(yearDirectory, month)).filter(name => /^\d{2}\.md$/.test(name)).sort().reverse()) {
        const day = `${year}-${month}-${file.slice(0, 2)}`;
        // index.md 就放在 digest/ 下，链接是相对它的；再带一层 digest/ 会点成 digest/digest/...
        entries.push({ day, relative: [year, month, file].join('/') });
      }
    }
  }
  entries.sort((left, right) => right.day.localeCompare(left.day));
  const lines = ['# 私信日报索引', '', `共 ${entries.length} 天。最近 60 天：`, ''];
  for (const entry of entries.slice(0, 60)) lines.push(`- [${entry.day}](${entry.relative})`);
  if (!entries.length) lines.push('- 还没有日报');
  writeAtomic(path.join(root, 'digest', 'index.md'), `${lines.join('\n')}\n`);
}

export function readDayDigest({ root, day } = {}) {
  try {
    const paths = digestPaths(root, day);
    const value = JSON.parse(fs.readFileSync(paths.json, 'utf8'));
    if (value?.version !== 1 || value.day !== day || !Array.isArray(value.contacts)) return null;
    return value;
  } catch { return null; }
}

// 注入用：只给最近几天、只给这个人，长度压到一小段，别把回复预算吃掉。
export function recentDigestLines({ root, days = 2, contactId, maximum = 220, now = Date.now() } = {}) {
  const chunks = [];
  for (let offset = 1; offset <= days; offset += 1) {
    const day = digestDay(new Date(now).getTime() - offset * 86_400_000);
    const digest = readDayDigest({ root, day });
    const record = digest?.contacts?.find(item => item.key === contactId);
    if (!record) continue;
    const parts = [];
    if (record.topics?.length) parts.push(record.topics.join('、'));
    if (record.promises?.length) parts.push('约好：' + record.promises.join('；'));
    if (record.followups?.length) parts.push('没聊完：' + record.followups.join('；'));
    const text = parts.join('；') || record.summary || '';
    // 日期与相对称呼必须一致：offset=2 是前天，不能再叫「昨天（12-11）前两天」。
    // 日期与相对称呼必须一致：offset=2 是前天，不能再叫「昨天（12-11）前两天」。
    if (text) chunks.push(`${offset === 1 ? '昨天' : '前天'}（${day.slice(5)}）聊过：${text}`);
  }
  // 按整段取舍，别把最后一句从中间切断——模型读到半句比没给更糟。
  const kept = [];
  let size = 0;
  for (const chunk of chunks) {
    const piece = chunk.length > maximum ? chunk.slice(0, maximum) : chunk;
    const cost = size ? piece.length + 1 : piece.length;
    if (size + cost > maximum) break;
    kept.push(piece);
    size += cost;
  }
  return kept.join('\n');
}
