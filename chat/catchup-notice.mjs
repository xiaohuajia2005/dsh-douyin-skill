// 补答被挡住时的日志去重。
//
// 为什么需要：补答被挡（输入框有草稿等）时，下一轮轮询会重新读一遍会话、重新判定一次，
// 于是同一条消息、同一个原因每分钟写一条事件。日志被刷成噪音，还看不出「其实一直是同一件事」。
// 这里只回答「这一次要不要记」，去重窗口内的重复一律静默。

export const CATCHUP_SKIP_NOTICE_MS = 10 * 60_000;

export function shouldLogCatchUpSkip(mark, { messageId, reason, phase } = {}, now = Date.now()) {
  // 水位对象缺失时不吞日志：宁可多记一条，也不要让排查少一条线索。
  if (!mark || typeof mark !== 'object') return true;
  const last = mark.catchUpSkipNotice;
  const at = Date.parse(last?.at || '');
  const same = Boolean(last) && last.messageId === messageId && last.reason === reason && Number.isFinite(at) && now - at < CATCHUP_SKIP_NOTICE_MS;
  if (same) return false;
  mark.catchUpSkipNotice = { messageId, reason, phase: phase ?? null, at: new Date(now).toISOString() };
  return true;
}
