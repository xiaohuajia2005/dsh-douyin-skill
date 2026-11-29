// ============================================================
// 事件时间的本机读数
//
// 日志里全是 UTC ISO，读的人要自己换算。2026-11-26 就是这样出的误读：
// 面板的"回复处理记录"回填了最近 30 条事件，横跨两天，界面只显示裸 ISO，
// 于是 11-25 那条「最后一条只静置 1.1 小时」被当成今天的判定，看起来像
// "昨天发的消息只隔了几个小时"。
//
// 这里的职责只有一个：把 ISO 换成北京时间，并把事件按天分组，
// 让"这是哪天的事"不用心算。判定逻辑不在这里。
// ============================================================

const TIME_ZONE = 'Asia/Shanghai';

const parts = (value, options) => {
  // null / 空串会被 new Date() 当成 1970-01-01，那是最糟的结果：看起来"有值"。
  if (value === null || value === undefined || value === '') return null;
  const at = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(at.getTime())) return null;
  return new Intl.DateTimeFormat('en-CA', { timeZone: TIME_ZONE, ...options }).formatToParts(at);
};
const pick = (list, type) => list?.find(item => item.type === type)?.value ?? null;

// YYYY-MM-DD（北京时间）。跨零点时 UTC 日期会差一天，所以不能直接切 ISO 前 10 位。
export function localDay(value) {
  const list = parts(value, { year: 'numeric', month: '2-digit', day: '2-digit' });
  if (!list) return null;
  return `${pick(list, 'year')}-${pick(list, 'month')}-${pick(list, 'day')}`;
}

// MM-DD HH:mm（北京时间）。人读日志要的是这个，不是 2026-11-25T14:59:47.675Z。
export function localStamp(value) {
  const list = parts(value, { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
  if (!list) return null;
  return `${pick(list, 'month')}-${pick(list, 'day')} ${pick(list, 'hour')}:${pick(list, 'minute')}`;
}

// HH:mm:ss（北京时间），给事件行用。
export function localClock(value) {
  const list = parts(value, { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
  if (!list) return null;
  return `${pick(list, 'hour')}:${pick(list, 'minute')}:${pick(list, 'second')}`;
}

// 相对今天的说法。只对"今天/昨天/前天"给中文，更早的直接用日期。
export function dayLabel(day, today = localDay(Date.now())) {
  if (!day) return '时间不明';
  if (!today) return day;
  if (day === today) return '今天';
  const shift = (from, to) => Math.round((Date.parse(`${from}T00:00:00+08:00`) - Date.parse(`${to}T00:00:00+08:00`)) / 86_400_000);
  const gap = shift(today, day);
  if (gap === 1) return '昨天';
  if (gap === 2) return '前天';
  return day;
}

// 事件按天分组：最近的排在前面，组内最新在前。空事件返回 []。
export function groupEvents(events, { now = Date.now() } = {}) {
  const list = Array.isArray(events) ? events.filter(item => item && typeof item === 'object') : [];
  const today = localDay(now);
  const buckets = new Map();
  for (const event of list) {
    const day = localDay(event.at) ?? 'unknown';
    if (!buckets.has(day)) buckets.set(day, []);
    buckets.get(day).push(event);
  }
  return [...buckets.entries()]
    .sort((left, right) => String(right[0]).localeCompare(String(left[0])))
    .map(([day, items]) => ({
      day,
      label: dayLabel(day, today),
      items: items.slice().sort((left, right) => String(right.at ?? '').localeCompare(String(left.at ?? ''))),
    }));
}

// 一条事件的单行摘要：时间 + 类型 + 最要紧的那个字段。
// 只挑可读性最高的一个字段，不把整份 JSON 摊在面板上。
// summary 排在第三位：每日问候审计只带这一句自然语言，别的字段都没有可读性。
const DETAIL_KEYS = ['kind', 'reason', 'summary', 'message', 'code', 'contextMessages', 'failureCode', 'attempts'];

export function summarizeEvent(event) {
  if (!event || typeof event !== 'object') return '';
  const detail = DETAIL_KEYS.map(key => (event[key] === null || event[key] === undefined ? null : `${key}=${event[key]}`)).filter(Boolean).slice(0, 2).join(' ');
  return detail ? `${event.type} · ${detail}` : String(event.type ?? '');
}
