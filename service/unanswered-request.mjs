// ============================================================
// 「标记遗留待处理消息」的跨进程投递
//
// 和 service/resume-request.mjs 同一思路：界面进程不碰别人的水位，
// 落一条请求，由正在运行的回复进程在 1 秒心跳里执行。
//
// 与解除暂停的差别：这里的请求带着"当时看到的列表快照"，执行方要重新比一次 ——
// 校验在服务进程里做（见 service/unanswered-selection.mjs），不在这里。
// 这里只管：去重、取走即删、过夜不执行、坏文件按空处理。
// ============================================================
import fs from 'node:fs';
import path from 'node:path';
import { normalizeUnansweredSelection } from './unanswered-selection.mjs';

const FILE = 'unanswered-requests.json';
const MAX_REQUESTS = 10;
const MAX_AGE_MS = 24 * 3_600_000;
const HEX = /^[a-f0-9]{64}$/;

export function unansweredRequestFile(stateDir) { return path.join(stateDir, FILE); }

const keyOf = recordIds => recordIds.slice().sort().join(',');

const isValidEntry = item => Boolean(item)
  && Array.isArray(item.recordIds) && item.recordIds.length > 0 && item.recordIds.length <= 200
  && item.recordIds.every(id => typeof id === 'string' && HEX.test(id))
  && (item.snapshot === undefined || (typeof item.snapshot === 'string' && HEX.test(item.snapshot)))
  && Number.isFinite(Date.parse(item.requestedAt));

function readAll(file) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch { return []; }
  try {
    const parsed = JSON.parse(raw);
    if (parsed?.version !== 1 || !Array.isArray(parsed.requests)) return [];
    return parsed.requests.filter(isValidEntry).slice(0, MAX_REQUESTS);
  } catch { return []; }
}

// 非破坏性读取：列表接口用它把"已提交、还没执行"的几条先摘掉，
// 否则用户点完再刷新，看到它们还在列表里，会以为没生效。
export function readUnansweredRequests(stateDir, { now = Date.now(), maxAgeMs = MAX_AGE_MS } = {}) {
  return readAll(unansweredRequestFile(stateDir)).filter(item => now - Date.parse(item.requestedAt) <= maxAgeMs);
}

export function requestUnansweredHandled(stateDir, input, { now = Date.now() } = {}) {
  const normalized = normalizeUnansweredSelection(input);
  const file = unansweredRequestFile(stateDir);
  const key = keyOf(normalized.recordIds);
  const requests = readAll(file).filter(item => keyOf(item.recordIds) !== key);
  if (requests.length >= MAX_REQUESTS) throw Object.assign(new Error('待执行的标记过多，请稍后再试。'), { status: 409 });
  requests.push({ ...normalized, requestedAt: new Date(now).toISOString() });
  fs.mkdirSync(stateDir, { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify({ version: 1, requests }, null, 2), { mode: 0o600 });
  fs.renameSync(temp, file);
  return { file, pending: requests.length };
}

export function takeUnansweredRequests(stateDir, { now = Date.now(), maxAgeMs = MAX_AGE_MS } = {}) {
  const file = unansweredRequestFile(stateDir);
  if (!fs.existsSync(file)) return [];
  const requests = readAll(file).filter(item => now - Date.parse(item.requestedAt) <= maxAgeMs);
  try { fs.unlinkSync(file); } catch { /* 已被另一个入口取走，这一份不重复执行。 */ }
  return requests;
}
