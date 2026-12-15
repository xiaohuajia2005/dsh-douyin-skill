// service/event-log.mjs —— 运行事件日志的轮转、压缩、过期清理与正文脱敏
//
// 2026-12-15 审计要求：
//   1) 日志按日轮转、压缩、过期删除（原来 chat-events.jsonl 只增不减，已 43MB）。
//   2) 消息正文默认不落盘，保留必要审计字段（长度、摘要、类型、id、时间）并脱敏。
//      需要保留正文做日报/风格学习时，显式设置环境变量 DOUYIN_LOG_MESSAGE_BODY=1。
//
// 轮转约定：
//   - 活动文件始终是 <prefix>.jsonl（如 chat-events.jsonl），面板与实时读取只认它。
//   - 轮转发生在「日期变了」或「再写一行会超过 maxBytes」时：活动文件改名为
//     <prefix>.<YYYY-MM-DD>.<seq>.jsonl.gz 并 gzip 压缩；活动文件从空开始。
//   - 压缩失败时保留未压缩的 <prefix>.<YYYY-MM-DD>.<seq>.jsonl，绝不丢日志。
//   - 过期文件按文件名里的日期清理（默认保留 14 天），并限制归档数量。
//
// 读取函数同时兼容活动文件与归档（.jsonl / .jsonl.gz），避免轮转后跨天的
// 日报、当天对话摘要、面板最近事件读不到数据。

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { createHash } from 'node:crypto';

export const EVENT_LOG_MAX_BYTES = 8 * 1024 * 1024;
export const EVENT_LOG_RETENTION_DAYS = 14;
export const EVENT_LOG_MAX_ARCHIVES = 120;
export const BODY_PLACEHOLDER = '[正文已省略]';
const TAIL_BYTES = 64 * 1024;
const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

const shanghaiDayFormat = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' });
export function shanghaiDayOf(now = Date.now()) {
  const value = typeof now === 'string' ? Date.parse(now) : now;
  return shanghaiDayFormat.format(new Date(Number.isFinite(value) ? value : Date.now()));
}

export function eventBodiesEnabled(env = process.env) {
  return env?.DOUYIN_LOG_MESSAGE_BODY === '1';
}

function bodyDigest(value) {
  return createHash('sha256').update(value).digest('hex').slice(0, 12);
}

// 递归把消息正文替换成「长度 + 摘要」。字段名约定：text / draft / content / body 为正文；
// samples / repeated 为正文数组。其余字段（id、recipientId、媒体类型、时间、计数、诊断 message）保留。
export function sanitizeEventForLog(event, { includeBodies = false } = {}) {
  if (includeBodies) return event;
  const strip = (value, depth = 0) => {
    if (depth > 8) return value;
    if (Array.isArray(value)) return value.map(item => strip(item, depth + 1));
    if (!value || typeof value !== 'object') return value;
    const output = {};
    for (const [key, raw] of Object.entries(value)) {
      if (typeof raw === 'string' && ['text', 'draft', 'content', 'body'].includes(key)) {
        if (raw.length) {
          output[key] = BODY_PLACEHOLDER;
          output[`${key}Length`] = raw.length;
          output[`${key}Digest`] = bodyDigest(raw);
        } else output[key] = raw;
        continue;
      }
      if (Array.isArray(raw) && ['samples', 'repeated'].includes(key) && raw.every(item => typeof item === 'string')) {
        output[key] = raw.map(item => (item ? BODY_PLACEHOLDER : item));
        const lengths = raw.map(item => item.length);
        if (lengths.some(length => length > 0)) {
          output[`${key}Lengths`] = lengths;
          output[`${key}Digests`] = raw.map(item => (item ? bodyDigest(item) : ''));
        }
        continue;
      }
      output[key] = strip(raw, depth + 1);
    }
    return output;
  };
  return strip(event);
}

function archivePatternOf(file) {
  const dir = path.dirname(file);
  const base = path.basename(file);
  const stem = base.endsWith('.jsonl') ? base.slice(0, -'.jsonl'.length) : base.replace(/\.[^.]+$/, '');
  const extension = base.endsWith('.jsonl') ? '.jsonl' : path.extname(base) || '';
  const escapedStem = stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const escapedExt = extension.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return {
    dir,
    stem,
    extension,
    regex: new RegExp(`^${escapedStem}\\.(\\d{4}-\\d{2}-\\d{2})\\.(\\d+)${escapedExt}(\\.gz)?$`),
  };
}

export function listEventArchives(file) {
  const { dir, regex } = archivePatternOf(file);
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return []; }
  const items = [];
  for (const name of names) {
    const match = regex.exec(name);
    if (!match) continue;
    const full = path.join(dir, name);
    let mtimeMs = 0;
    try { mtimeMs = fs.statSync(full).mtimeMs; } catch { continue; }
    items.push({ name, path: full, day: match[1], seq: Number(match[2]), gzip: Boolean(match[3]), mtimeMs });
  }
  return items.sort((left, right) => left.day.localeCompare(right.day) || left.seq - right.seq);
}

function lastEventDayOf(file) {
  let descriptor;
  try { descriptor = fs.openSync(file, 'r'); } catch { return null; }
  try {
    const size = fs.fstatSync(descriptor).size;
    if (!size) return null;
    const length = Math.min(size, TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    fs.readSync(descriptor, buffer, 0, length, size - length);
    const lines = buffer.toString('utf8').split('\n').filter(Boolean);
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      if (length < size && index === 0) break; // 第一行可能被截断
      try {
        const event = JSON.parse(lines[index]);
        if (typeof event?.day === 'string' && DAY_PATTERN.test(event.day)) return event.day;
        if (typeof event?.at === 'string' && Number.isFinite(Date.parse(event.at))) return shanghaiDayOf(event.at);
      } catch { /* 继续往前找 */ }
    }
  } finally { fs.closeSync(descriptor); }
  try { return shanghaiDayOf(fs.statSync(file).mtimeMs); } catch { return null; }
}

function pruneArchives(file, now, { retentionDays, maxArchives }) {
  const archives = listEventArchives(file);
  if (!archives.length) return [];
  const nowMs = typeof now === 'string' ? Date.parse(now) : now;
  const cutoff = shanghaiDayOf(nowMs - Math.max(0, retentionDays) * 86_400_000);
  const removed = [];
  const kept = [];
  for (const item of archives) {
    const expired = retentionDays > 0 && item.day < cutoff;
    if (expired) { try { fs.unlinkSync(item.path); removed.push(item.name); } catch { /* 下一轮再试 */ } }
    else kept.push(item);
  }
  if (maxArchives > 0 && kept.length > maxArchives) {
    for (const item of kept.slice(0, kept.length - maxArchives)) {
      try { fs.unlinkSync(item.path); removed.push(item.name); } catch { /* 下一轮再试 */ }
    }
  }
  return removed;
}

// 把活动文件轮转成归档：先 gzip 再删原文件；gzip 失败则保留未压缩归档（名字不同，不覆盖）。
export function rotateEventLog(file, { now = Date.now(), day = null } = {}) {
  let size = 0;
  try { size = fs.statSync(file).size; } catch { return null; }
  if (size <= 0) return null;
  const archiveDay = day || lastEventDayOf(file) || shanghaiDayOf(now);
  const { dir, stem, extension } = archivePatternOf(file);
  let seq = 1;
  let candidate = null;
  for (;;) {
    const base = `${stem}.${archiveDay}.${seq}${extension}`;
    const plain = path.join(dir, base);
    const gz = `${plain}.gz`;
    if (!fs.existsSync(plain) && !fs.existsSync(gz)) { candidate = { plain, gz, base }; break; }
    seq += 1;
  }
  const buffer = fs.readFileSync(file);
  try {
    const compressed = zlib.gzipSync(buffer, { level: 6 });
    fs.writeFileSync(candidate.gz, compressed, { mode: 0o600 });
    fs.unlinkSync(file);
    return { archive: path.basename(candidate.gz), gzip: true, bytes: buffer.length };
  } catch {
    try {
      fs.writeFileSync(candidate.plain, buffer, { mode: 0o600 });
      fs.unlinkSync(file);
      return { archive: path.basename(candidate.plain), gzip: false, bytes: buffer.length };
    } catch {
      return null; // 归档失败时不删活动文件，下次再轮转
    }
  }
}

export function appendEventLog(file, event, {
  now = Date.now(),
  includeBodies = false,
  maxBytes = EVENT_LOG_MAX_BYTES,
  retentionDays = EVENT_LOG_RETENTION_DAYS,
  maxArchives = EVENT_LOG_MAX_ARCHIVES,
} = {}) {
  const stored = sanitizeEventForLog(event, { includeBodies });
  const line = `${JSON.stringify(stored)}\n`;
  const lineBytes = Buffer.byteLength(line);
  const today = shanghaiDayOf(now);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let rotated = null;
  let size = 0;
  try { size = fs.statSync(file).size; } catch { size = 0; }
  if (size > 0) {
    const dayChanged = lastEventDayOf(file) !== today;
    if (dayChanged || size + lineBytes > maxBytes) rotated = rotateEventLog(file, { now });
  }
  fs.appendFileSync(file, line, { mode: 0o600 });
  pruneArchives(file, now, { retentionDays, maxArchives });
  return { rotated, bytes: lineBytes };
}

function parseLines(lines) {
  const events = [];
  for (const line of Array.isArray(lines) ? lines : []) {
    if (typeof line !== 'string' || !line.trim()) continue;
    try { events.push(JSON.parse(line)); } catch { /* 半行或损坏行跳过 */ }
  }
  return events;
}

function readTailLinesSync(file, maxBytes) {
  let descriptor;
  try { descriptor = fs.openSync(file, 'r'); } catch { return []; }
  try {
    const size = fs.fstatSync(descriptor).size;
    if (!size) return [];
    const length = Math.min(size, Math.max(1, maxBytes));
    const buffer = Buffer.alloc(length);
    fs.readSync(descriptor, buffer, 0, length, size - length);
    const lines = buffer.toString('utf8').split('\n');
    if (size > length) lines.shift();
    return lines.filter(Boolean);
  } finally { fs.closeSync(descriptor); }
}

function readArchiveLinesSync(item) {
  try {
    const buffer = fs.readFileSync(item.path);
    const text = item.gzip ? zlib.gunzipSync(buffer).toString('utf8') : buffer.toString('utf8');
    return text.split('\n').filter(Boolean);
  } catch { return []; }
}

// 最近 limit 条事件：优先活动文件尾部；不够再往前翻归档。
export function recentEventLog(file, limit = 30) {
  const active = readTailLinesSync(file, TAIL_BYTES);
  const events = parseLines(active);
  if (events.length >= limit) return events.slice(-limit);
  const archives = listEventArchives(file).reverse();
  for (const item of archives) {
    const older = parseLines(readArchiveLinesSync(item));
    // 归档可能有十几万行；不能把整个数组展开成 unshift 的实参（会栈溢出）。
    const merged = older.concat(events);
    const start = Math.max(0, merged.length - limit);
    events.length = 0;
    for (let index = start; index < merged.length; index += 1) events.push(merged[index]);
    if (events.length >= limit) break;
  }
  return events.slice(-limit);
}

// 某一天的事件行（字符串），用于当天对话摘要/日报：归档里同日的整份读取 + 活动文件尾部。
export function readEventLinesForDay(file, day, { maxActiveBytes = 16 * 1024 * 1024 } = {}) {
  const { dir, stem, extension } = archivePatternOf(file);
  const archives = listEventArchives(file).filter(item => item.day === day);
  // 也兼容未压缩、用扩展名区分的旧命名：<stem>.<day>[-N]<ext>
  try {
    for (const name of fs.readdirSync(dir)) {
      const match = new RegExp(`^${stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.(\\d{4}-\\d{2}-\\d{2})(?:-\\d+)?${extension.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`).exec(name);
      if (match && match[1] === day) archives.push({ name, path: path.join(dir, name), day, seq: 0, gzip: false, mtimeMs: 0 });
    }
  } catch { /* 目录不存在时只有活动文件 */ }
  const lines = [];
  for (const item of archives.sort((left, right) => left.seq - right.seq)) {
    for (const line of readArchiveLinesSync(item)) lines.push(line);
  }
  for (const line of readTailLinesSync(file, maxActiveBytes)) lines.push(line);
  return lines;
}

export function readEventsForDay(file, day, options) {
  return parseLines(readEventLinesForDay(file, day, options)).filter(event => event?.day === day);
}
