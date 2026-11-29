// service/poll-throttle.mjs —— 每轮最多读几个会话（2026-11-28）
//
// 背景：一轮 poll 原本会连着读全部许可会话。单次读会话要 6–9 秒（切会话、
// 等身份稳定、读 DOM），4 个会话就是 30 秒以上。这整段时间聊天窗口锁被独占，
// 用户在面板上点任何东西都只能排队，现场表现就是"会话功能非常卡"
// （实测 100 秒采样里锁有 72% 时间被占，单次持有 36 秒）。
//
// 这里只做**选择**：这一轮读哪几个、下一轮从哪开始。真正的读取仍在
// chat-service.poll 里，所以这是纯函数，可以单独测。
//
// 语义：
// - 每轮最多 max 个，优先读 incomingPriority 里的（调用方已把它们排在前面）；
// - 按游标轮转，保证后面的会话不会因为总被截断而永远读不到；
// - 没有可读的就返回空集合，调用方直接结束这一轮，不拿锁。

export const MAX_READS_PER_POLL = 2;

export function limitReadsPerPoll({ prioritized = [], toRead, cursor = 0, max = MAX_READS_PER_POLL } = {}) {
  const total = prioritized.length;
  if (!total) return { ids: new Set(), cursor: 0 };
  // 空轮不推游标：这一轮什么都没读，下轮还要从原处开始，否则会白白跳过会话。
  if (!(toRead instanceof Set) || !toRead.size) return { ids: new Set(), cursor: Number.isInteger(cursor) ? cursor : 0 };
  if (!Number.isInteger(max) || max < 1) throw new TypeError('每轮读取上限须为正整数。');
  const size = Math.min(max, total);
  const start = ((Number.isInteger(cursor) ? cursor : 0) % total + total) % total;
  const rotated = [...prioritized.slice(start), ...prioritized.slice(0, start)];
  const picked = rotated.filter((contact) => toRead.has(contact.id)).slice(0, size);
  if (!picked.length) return { ids: new Set(), cursor: start };
  // 游标按"这一轮实际读到的最后一个"往后挪：只按 start + size 推进会跳过被过滤掉的会话。
  const lastIndex = prioritized.findIndex((contact) => contact.id === picked[picked.length - 1].id);
  return { ids: new Set(picked.map((contact) => contact.id)), cursor: ((lastIndex >= 0 ? lastIndex : start) + 1) % total };
}
