// ============================================================
// 手动解除联系人的暂停 —— 跨进程投递
//
// 背景（2026-11-27）：解除暂停原来要求"先停止自动回复"，靠 withChatPaused 把
// 整个好友互动停下来再改水位。用户那边停不掉（或不想停：一停就要重新等页面、
// 重新建基线），于是两处误停的会话就永远解不开。
//
// 现在解除暂停不再需要停止：持有 worker 锁的进程自己直接改内存；写请求的入口
// 可能是另一个进程（设置页 / 工具调用），它没法安全地碰别人的水位，于是落一个
// 请求文件，由正在运行的那个进程在心跳里取走并立即执行 —— 和 stopFile 同一思路，
// 只是一次性、按会话排队。
// ============================================================
import fs from 'node:fs';
import path from 'node:path';

const FILE = 'resume-requests.json';
const MAX_REQUESTS = 20;
const MAX_AGE_MS = 24 * 3_600_000;

const isValidId = value => typeof value === 'string' && value.length > 0 && value.length <= 500;
const isValidRequest = item => Boolean(item) && isValidId(item.recipientId) && Number.isFinite(Date.parse(item.requestedAt));

export function resumeRequestFile(stateDir) { return path.join(stateDir, FILE); }

function readRequests(file) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch { return []; }
  try {
    const parsed = JSON.parse(raw);
    // 版本或结构对不上就是看不懂：当空处理，不让半截文件把解除暂停永久卡住。
    if (parsed?.version !== 1 || !Array.isArray(parsed.requests)) return [];
    return parsed.requests.filter(isValidRequest).slice(0, MAX_REQUESTS);
  } catch { return []; }
}

// 同一会话只保留一条：连点两次不该在两个进程里各执行一遍。
export function requestContactResume(stateDir, recipientId, { now = Date.now() } = {}) {
  if (!isValidId(recipientId)) throw new Error('要解除暂停的会话标识无效。');
  const file = resumeRequestFile(stateDir);
  const requests = readRequests(file).filter(item => item.recipientId !== recipientId);
  if (requests.length >= MAX_REQUESTS) throw new Error('待处理的解除暂停请求过多，请稍后再试。');
  requests.push({ recipientId, requestedAt: new Date(now).toISOString() });
  fs.mkdirSync(stateDir, { recursive: true });
  // 先写临时文件再改名：读的一方要么读到旧的空列表，要么读到完整的新列表。
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify({ version: 1, requests }, null, 2), { mode: 0o600 });
  fs.renameSync(temp, file);
  return { file, pending: requests.length };
}

// 取走即删：一个请求只该被执行一次。过夜的请求不再执行——那时的页面状态早已不是
// 用户点"解除暂停"时看到的样子，宁可他再点一次。
export function takeContactResumeRequests(stateDir, { now = Date.now(), maxAgeMs = MAX_AGE_MS } = {}) {
  const file = resumeRequestFile(stateDir);
  if (!fs.existsSync(file)) return [];
  const requests = readRequests(file).filter(item => now - Date.parse(item.requestedAt) <= maxAgeMs);
  try { fs.unlinkSync(file); } catch { /* 已被另一个入口取走，这一份不重复执行。 */ }
  return requests;
}
