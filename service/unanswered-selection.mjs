// ============================================================
// 「标记遗留待处理消息为已处理」—— 选择集的校验与落地
//
// 2026-11-27：这段逻辑原来整块写在 chat-service.markUnansweredHandled 里，
// 且只允许在服务停下时跑。要让它在运行中也能用（本进程 / 别的进程 / 没人在跑
// 三条路各自校验一次），就得把"校验"和"改标记"拆成可复用的纯逻辑，
// 否则三处各写一遍，早晚有一处忘了比快照。
// ============================================================
import { isOpenBacklogRecord } from '../chat-message.mjs';
import { unansweredItems, unansweredSnapshot } from '../evidence/unanswered-ledger.mjs';

const HEX = /^[a-f0-9]{64}$/;

// 400 级：请求本身不成立（界面传错、批量不带快照）。
export function normalizeUnansweredSelection({ recordIds, snapshot } = {}) {
  if (!Array.isArray(recordIds) || !recordIds.length || recordIds.length > 200
    || recordIds.some(id => typeof id !== 'string' || !HEX.test(id))
    || new Set(recordIds).size !== recordIds.length) throw Object.assign(new Error('待处理消息标识无效。'), { status: 400 });
  if (snapshot !== undefined && (typeof snapshot !== 'string' || !HEX.test(snapshot))) throw Object.assign(new Error('待处理消息快照无效。'), { status: 400 });
  if (recordIds.length > 1 && snapshot === undefined) throw Object.assign(new Error('批量处理必须核对当前列表快照。'), { status: 400 });
  return { recordIds: recordIds.slice(), ...(snapshot === undefined ? {} : { snapshot }) };
}

// 404/409 级：请求成立但已经过期（别人先标了、期间又来了新消息）。
// 已经不在列表里的记录按"已经处理过"放过，不报错 —— 重复点击不该报 404。
//
// excluded：已经提交、还没执行的那些记录。界面拿到的快照是"摘掉 pending 之后"算的，
// 这里必须用同一套口径，否则批量操作会永远 409。
// skipSnapshot：由另一个进程执行投递过来的请求时用。快照在投递那一刻已经比过，
// 执行方只需要再确认这几条记录还开着 —— 它手里没有当时的列表口径。
export function inspectUnansweredSelection({ policy, watermarks }, { recordIds, snapshot }, { excluded = null, skipSnapshot = false } = {}) {
  const all = unansweredItems(watermarks, policy);
  const byId = new Map(all.map(entry => [entry.recordId, entry]));
  const targets = recordIds.map(id => byId.get(id));
  if (targets.some(entry => !entry)) throw Object.assign(new Error('待处理消息不存在或已更新，请刷新列表。'), { status: 404 });
  const unresolved = targets.filter(entry => isOpenBacklogRecord(entry.item));
  if (!unresolved.length) return { all, unresolved, alreadyHandled: true };
  if (!skipSnapshot && snapshot !== undefined) {
    const basis = excluded ? all.filter(entry => !excluded.has(entry.recordId)) : all;
    if (snapshot !== unansweredSnapshot(basis)) throw Object.assign(new Error('待处理列表已变化，请刷新后确认；新到达的消息不会被本次处理。'), { status: 409 });
  }
  return { all, unresolved, alreadyHandled: false };
}

// 只改内存，不落盘：调用方决定什么时候 persist（三条路的落盘时机不同）。
export function settleUnansweredSelection(unresolved, { at = new Date().toISOString() } = {}) {
  for (const { item } of unresolved) {
    item.handledByUserAt = at;
    item.handledBy = 'user';
    item.handledMethod = 'mark-handled-no-resend';
    item.handledNote = '用户在当前界面标为已处理，不补发。';
  }
  return { at, count: unresolved.length, contacts: [...new Set(unresolved.map(entry => entry.contact.id))] };
}
