// ============================================================
// 每日问候覆盖审计
//
// 起点是 2026-11-26 发现的一个静默：四文鱼连续三天没收到任何消息，
// 日志里却只有"对方还有话没回，交给补答"。问候以为补答在管，补答早就超窗，
// 两边都不动，也没有任何地方说得出"今天这个人没被联系"。
//
// 所以这里每天 22 点做一件很窄的事：把「今天该不该问候、到底问候到了没有」
// 逐位算清楚，落一份可读的账。它不发送、不改水位、不读网页，纯本地计算。
//
// 为什么是 22 点：静默从 23 点开始，留一小时还能补救。审计发现"可发却没发"时
// 由调用方触发下一轮问候，而不是在这里直接发 —— 发送要过身份核对和许可闸门。
// ============================================================

import { localDay, localStamp } from './event-time.mjs';

export const GREET_AUDIT_HOUR = 22;
export const GREET_AUDIT_FILE = 'greet-audit.json';

const TIME_ZONE = 'Asia/Shanghai';

// 北京时间的小时数（0-23）。跨时区跑时不能用 getHours()。
export function localHour(now = Date.now()) {
  const at = now instanceof Date ? now : new Date(now);
  if (!Number.isFinite(at.getTime())) return null;
  const hour = new Intl.DateTimeFormat('en-GB', { timeZone: TIME_ZONE, hour: '2-digit', hour12: false }).format(at);
  const value = Number(hour);
  // Intl 在午夜可能给 "24"，归一到 0。
  return Number.isFinite(value) ? value % 24 : null;
}

// 2026-12-20：问候的"一天"可以配置起点（dayStartHour，默认 0）。配置 4 表示
// 04:00 → 次日 04:00（仍按 Asia/Shanghai）：把时刻往前拨 4 小时再取北京日期即可。
export function greetDay(value, dayStartHour = 0) {
  const at = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(at.getTime())) return null;
  const hour = ((Math.floor(Number(dayStartHour) || 0) % 24) + 24) % 24;
  return localDay(new Date(at.getTime() - hour * 3_600_000));
}

// 今天该不该审计：到点、且今天还没审过。一天只审一次，失败也不重试 ——
// 重试只会让面板里堆同一件事的多条记录。
export function greetAuditDue({ now = Date.now(), record = null, hour, dayStartHour = 0 } = {}) {
  const current = Number.isFinite(Number(hour)) ? Number(hour) % 24 : localHour(now);
  if (current === null) return { due: false, reason: '拿不到本机时间。' };
  if (current < GREET_AUDIT_HOUR) return { due: false, reason: `未到 ${GREET_AUDIT_HOUR} 点。` };
  const day = greetDay(now, dayStartHour);
  if (!day) return { due: false, reason: '拿不到本机日期。' };
  if (record?.day === day) return { due: false, reason: '今天已经审计过。' };
  return { due: true, day, hour: current };
}

const stamp = value => localStamp(value) ?? '时间不明';

const textOf = message => {
  const text = String(message?.text ?? '').replace(/[\u0000-\u001f\u007f]/gu, ' ').trim();
  if (text) return text.slice(0, 40);
  const media = message?.media;
  if (media?.type) return `（${media.type}）`;
  return '';
};

// 今天有没有从这位好友这里出去过消息。水位里的 context 只保留最近若干条，
// 但 22 点审计看的正是当天，够用。
function outgoingToday(mark, day, dayStartHour = 0) {
  const list = Array.isArray(mark?.context) ? mark.context : [];
  let latest = null;
  for (const message of list) {
    if (message?.sender !== 'outgoing') continue;
    const at = message.sentAt || message.timestamp;
    if (greetDay(at, dayStartHour) !== day) continue;
    if (!latest || Date.parse(at) > Date.parse(latest)) latest = at;
  }
  return latest;
}

function lastMessageOf(mark) {
  const list = Array.isArray(mark?.context) ? mark.context : [];
  return list.length ? list.at(-1) : null;
}

// 逐位判定。返回的每一项都能单独读懂，不要求读者回头看别的文件。
export function buildGreetAudit({
  now = Date.now(),
  day,
  allowlist = [],
  proactiveState = {},
  watermarks = {},
  minIdleHours = 2,
  catchUpMaxAgeHours = 12,
  quiet = false,
  hour = null,
  dayStartHour = 0,
} = {}) {
  const today = day || greetDay(now, dayStartHour);
  const at = new Date(now).toISOString();
  const idleLimit = Number.isFinite(Number(minIdleHours)) ? Math.max(0, Number(minIdleHours)) : 2;
  const catchUpLimit = Number.isFinite(Number(catchUpMaxAgeHours)) && Number(catchUpMaxAgeHours) > 0 ? Number(catchUpMaxAgeHours) : 12;
  const contacts = Array.isArray(allowlist) ? allowlist.filter(item => item && typeof item.id === 'string' && item.id) : [];
  const greeted = [], replied = [], missed = [], retryable = [];

  for (const contact of contacts) {
    const name = typeof contact.name === 'string' && contact.name.trim() ? contact.name.trim() : '未命名会话';
    const mark = watermarks?.contacts?.[contact.id] ?? null;
    const record = proactiveState?.contacts?.[contact.id] ?? null;

    // 已问候：主动消息账本里今天有记录，这是最直接的证据。
    if (record && record.day === today && Number(record.count) > 0) {
      greeted.push({ id: contact.id, name, at: record.lastSentAt ?? null, stamp: stamp(record.lastSentAt) });
      continue;
    }
    const last = lastMessageOf(mark);
    // 今天有出站只能证明"联系过"，前提是没有留下没回上的尾巴：
    // 先回了两句、对方又发来一条、之后没管 —— 这种必须报出来，不能被"今天发过消息"盖掉。
    if (last?.sender !== 'incoming') {
      const repliedAt = outgoingToday(mark, today, dayStartHour);
      if (repliedAt) {
        replied.push({ id: contact.id, name, at: repliedAt, stamp: stamp(repliedAt) });
        continue;
      }
    }

    // 没联系上：把原因说到具体人、具体那一刻，而不是一句"未问候"。
    const lastAt = last ? (last.sentAt || last.timestamp || null) : null;
    const lastMs = Date.parse(lastAt ?? '');
    const idleHours = Number.isFinite(lastMs) ? Math.max(0, (now - lastMs) / 3_600_000) : null;
    const base = { id: contact.id, name, lastSender: last?.sender ?? null, lastAt, lastStamp: last ? stamp(lastAt) : null, idleHours, preview: last ? textOf(last) : '' };

    if (contact.identityVerified !== true) {
      missed.push({ ...base, code: 'unverified', reason: '会话身份还没核对，问候不会发。' });
      continue;
    }
    if (mark?.status === 'paused') {
      missed.push({ ...base, code: 'paused', reason: `会话被暂停：${mark.reason || '需要人工处理'}。` });
      continue;
    }
    if (mark?.identityReviewRequired === true) {
      missed.push({ ...base, code: 'identity', reason: '会话身份需要重新核实，问候不会发。' });
      continue;
    }
    if (mark?.pending?.phase && !['handled-by-user', 'superseded'].includes(mark.pending.phase)) {
      missed.push({ ...base, code: 'pending-outbound', reason: `有一条待发内容停在 ${mark.pending.phase}，问候让路。` });
      continue;
    }
    if (!last) {
      missed.push({ ...base, code: 'no-messages', reason: '这个会话没有读到任何消息，无法判断该不该开口。' });
      continue;
    }
    if (last.sender === 'incoming') {
      const age = idleHours ?? 0;
      if (age > catchUpLimit) {
        missed.push({ ...base, code: 'stale-incoming', reason: `对方最后一条在 ${age.toFixed(1)} 小时前（${stamp(lastAt)}），已超补答窗口 ${catchUpLimit} 小时；本应换话题重新开口，但今天没发出去。`, retryable: true });
        retryable.push(contact.id);
      } else {
        missed.push({ ...base, code: 'await-catchup', reason: `对方最后一条在 ${age.toFixed(1)} 小时前（${stamp(lastAt)}），还在补答窗口内，但今天没补上。`, retryable: true });
        retryable.push(contact.id);
      }
      continue;
    }
    if (last.sender === 'outgoing') {
      const age = idleHours ?? 0;
      if (age < idleLimit) {
        missed.push({ ...base, code: 'idle', reason: `本人最后一条在 ${age.toFixed(1)} 小时前（${stamp(lastAt)}），未到静置 ${idleLimit} 小时；水位里没记到今天有出站，需核对。`, retryable: true });
        retryable.push(contact.id);
      } else {
        missed.push({ ...base, code: 'not-yet', reason: `最后一条是本人 ${age.toFixed(1)} 小时前发的（${stamp(lastAt)}），今天还没问候。`, retryable: true });
        retryable.push(contact.id);
      }
      continue;
    }
    missed.push({ ...base, code: 'direction', reason: '最后一条消息方向不明，问候不会发。' });
  }

  const summary = `今日 ${contacts.length} 位好友：问候 ${greeted.length}、回复 ${replied.length}、未联系 ${missed.length}。`;
  return {
    version: 1,
    day: today,
    at,
    hour: Number.isFinite(Number(hour)) ? Number(hour) : localHour(now),
    quiet: quiet === true,
    total: contacts.length,
    greeted,
    replied,
    missed,
    retryable,
    summary,
  };
}

// 面板/自检要的一句话。没有遗漏时也明说，避免"没报告"被当成"没检查"。
export function describeGreetAudit(audit) {
  if (!audit || typeof audit !== 'object') return '今天还没有问候覆盖审计记录。';
  const missed = Array.isArray(audit.missed) ? audit.missed : [];
  const head = `${audit.day} ${audit.quiet ? '（已过静默起点）' : ''}${audit.summary || ''}`.trim();
  if (!missed.length) return `${head} 每位好友今天都联系上了。`;
  const names = missed.map(item => `${item.name}（${item.code}）`).join('、');
  return `${head} 没联系上：${names}。`;
}
