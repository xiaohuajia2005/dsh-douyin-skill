// ============================================================
// 迟到新消息的救回判定（2026-12-14）
//
// 读会话是"相对窗口"模式：一次只看得见页面上渲染出来的那一段。要判一条消息
// 算这一轮的新尾巴，得同时满足"上次可信窗口对得上"和"页面确认已经滚到最新端"。
// 缺一个，消息就落进 baseline / known-old-window / old-history 三类，被当成
// "加载出来的历史行"只记水位、不回复。
//
// 现场（皖江哈士奇 conv:2885af47，2026-12-14）：21:31:23 对方发「你好。」，
// 21:34:21 被判历史跳过，21:36:31 才由十分钟一次的补答捞回来，迟了五分多钟；
// 同一个会话当天四次新消息全走了这条路，用户看到的就是"会话卡住不回"。
//
// 时间戳是独立于窗口对齐的证据：消息自带原文的服务器时间，晚于"我上一次开口"
// 就不可能是历史行。锚点选自己最后一次发出的消息，不能选上次读完的时间——
// 那次读取恰恰就是误判的那次，它会把水位推到自己后面，谁也救不回来。
//
// 两道保险，宁可晚回也不翻旧账：
//   1) 只救最近一小时内的消息，陈年积压交给基线，不当新消息补；
//   2) 只认"对方发来 + 绑定原生消息 ID + 时间严格更晚"，其余保持原判。
// ============================================================

// 这三类是"读到过、但不该回"的旧判，也是要被时间戳复核的对象。
export const OLD_ARRIVAL_KINDS = ['baseline', 'known-old-window', 'old-history'];

// 救回窗口：超过这个时长的消息，归基线或补答管，不当新一轮新消息。
export const LATE_ARRIVAL_WINDOW_MS = 60 * 60_000;

const timeOf = item => {
  const at = Date.parse(item?.nativeCreatedAt || item?.sentAt || item?.timestamp || '');
  return Number.isFinite(at) ? at : null;
};

// 自己最后一条消息的时间。上下文里可能还留着更早的，从后往前找。
export function lastOutgoingAt(messages = []) {
  const list = Array.isArray(messages) ? messages : [];
  for (let index = list.length - 1; index >= 0; index -= 1) {
    if (list[index]?.sender !== 'outgoing') continue;
    const at = timeOf(list[index]);
    if (at !== null) return at;
  }
  return null;
}

export function isLateArrival(item, since, { now = Date.now(), windowMs = LATE_ARRIVAL_WINDOW_MS } = {}) {
  if (!item || item.sender !== 'incoming') return false;
  // 只有绑定原生 DOM 消息 ID 的行才谈得上"服务器时间"，内容指纹推出来的时间不可信。
  if (item.identitySource !== 'dom-message-id') return false;
  const createdAt = timeOf(item);
  if (createdAt === null || !Number.isFinite(since)) return false;
  if (createdAt <= since) return false;
  return now - createdAt <= Math.max(0, Number(windowMs) || LATE_ARRIVAL_WINDOW_MS);
}

// 返回 { old, recovered, discovered }：old 照旧只记水位；recovered 已改写成可直接回复的新尾巴；
// discovered 是"水位里没见过"的那部分新候选。
//
// seen 一并收进来算，是为了不让调用点自己先用 seen 过滤：2026-12-14 的那次手工改动
// 把调用点的 `const discovered = ...` 整行弄丢，轮询每条会话都在这里抛
// "discovered is not defined"、被暂停，面板上就一直是"尚未及时完成许可会话检查"。
// 筛选搬进函数里，调用点只能拿到返回值，漏声明这一类事故在结构上就不成立。
//
// since 缺省时退回 lastCheckedAt：严格更晚才救，同一秒也不算。
export function splitLateArrivals({
  messages = [], seen = [], qualifiedIds = new Set(), lastCheckedAt = null, since = undefined, now = Date.now(),
} = {}) {
  const list = Array.isArray(messages) ? messages : [];
  const seenIds = seen instanceof Set ? seen : new Set(Array.isArray(seen) ? seen : []);
  const discovered = list.filter((item) => !seenIds.has(item?.id));
  const anchor = Number.isFinite(since) ? since : Date.parse(lastCheckedAt || '');
  const old = [];
  const recovered = [];
  for (const item of discovered) {
    if (!OLD_ARRIVAL_KINDS.includes(item?.arrivalClassification) || qualifiedIds.has(item?.id)) continue;
    if (isLateArrival(item, anchor, { now })) {
      recovered.push({ ...item, arrivalClassification: 'new-tail', eligibleForReply: true, recoveredFrom: 'late-arrival-timestamp' });
      continue;
    }
    old.push(item);
  }
  return { old, recovered, discovered };
}
