// ============================================================
// 过期待答的归档（2026-12-14）
//
// 水位文件里的 unanswered 是"人工待答清单"，但历史项会一直堆着：
// 它们的消息早就滚出页面窗口，`mapBacklogMessages` 永远映射不上，积压重试
// 每轮都白跑一次，二十次后整条会话被降成"人工核对，六小时后再试"
// （现场：五个会话同时 retryCount=20，21:28 报 count=15）。
//
// 这里只做一件事：把超过窗口的开放项标成过期归档，让积压判定不再被它们拖住。
// 记录本身、审计、恢复证据一律不动；被归档的原样写进单独的归档文件，随时可查。
// ============================================================

export const STALE_BACKLOG_DEFAULT_DAYS = 1;

const DAY_MS = 86_400_000;

// 一项待答是什么时候欠下的。老记录里 at 与 skippedAt 都有，取先有的那个。
export function staleTimeOf(record) {
  const at = Date.parse(record?.at || record?.skippedAt || '');
  return Number.isFinite(at) ? at : null;
}

const isOpen = record => Boolean(record
  && !record.handledByUserAt
  && record.autoHandled !== true
  && !record.autoHandledAt
  && !record.staleArchivedAt);

const isStale = (record, cutoff) => {
  if (!isOpen(record)) return false;
  const at = staleTimeOf(record);
  // 没有时间戳的老记录同样不可达，一并归档，不能让它永远挂着。
  return at === null || at < cutoff;
};

// 就地修改 watermarks，返回归档结果（含被归档记录的快照，供调用方落盘）。
export function archiveStaleBacklog(watermarks, { now = Date.now(), days = STALE_BACKLOG_DEFAULT_DAYS } = {}) {
  const span = Math.max(0, Number(days) || STALE_BACKLOG_DEFAULT_DAYS) * DAY_MS;
  const cutoff = now - span;
  const archivedAt = new Date(now).toISOString();
  const archived = [];
  const summary = [];
  for (const [contactId, mark] of Object.entries(watermarks?.contacts || {})) {
    const records = Array.isArray(mark?.unanswered) ? mark.unanswered : [];
    const stale = records.filter(record => isStale(record, cutoff));
    if (!stale.length) continue;
    for (const record of stale) {
      record.staleArchivedAt = archivedAt;
      record.staleArchiveReason = 'stale-backlog-archived';
      record.staleArchiveDays = Math.max(0, Number(days) || STALE_BACKLOG_DEFAULT_DAYS);
    }
    archived.push({ contactId, records: stale.map(record => structuredClone(record)) });
    summary.push({
      contactId,
      archived: stale.length,
      remaining: records.filter(isOpen).length,
      total: records.length,
    });
    // 这批永远等不到证据，别再让它们把重试额度耗尽。近期的项照旧按节奏重试。
    const queue = mark?.autoBacklog;
    if (queue) {
      queue.retryCount = 0;
      queue.state = 'active';
      delete queue.nextRetryAt;
      delete queue.reason;
    }
  }
  return {
    version: 1,
    source: 'stale-backlog-archive-v1',
    archivedAt,
    cutoff: new Date(cutoff).toISOString(),
    days: Math.max(0, Number(days) || STALE_BACKLOG_DEFAULT_DAYS),
    summary,
    archived,
  };
}

export function describeArchive(result) {
  const total = result.summary.reduce((sum, item) => sum + item.archived, 0);
  if (!total) return '没有超过窗口的待答记录，水位不用改。';
  const lines = result.summary.map(item => `· ${item.contactId.slice(5, 13)}：归档 ${item.archived} 条，剩 ${item.remaining} 条在册`);
  return `共归档 ${total} 条过期待答（早于 ${result.cutoff}）：\n${lines.join('\n')}`;
}
