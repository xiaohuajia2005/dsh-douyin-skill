// ============================================================
// service/rescan-findings.mjs —— 被强杀之后那一段"没人看"的消息
//
// 场景：DSH 被 Windows 判未响应后直接结束，插件的 teardown 没跑。
// chat-watermarks.json 里每个会话都有 `seen`（已进过水位的消息 id）和
// `lastCheckedAt`（最后一次核对时间）。进程死在两者之间时，
// 那之后到达的入站消息既没进 seen、也没人回复，重启时又会被新基线
// 一口气标成 seen —— 从外面看就是"这条消息消失了"。
//
// 这里只做识别和成文：把"最后一次核对之后到达、却没进水位"的入站消息
// 挑出来，交给启动流程写一条事件、进自检报告。绝不在这里触发发送：
// 自动补发要过发送资格闸门（回复窗口、身份核对、未答证据），
// 而强杀恰恰把那份证据弄丢了。
// ============================================================

const PREVIEW_CHARS = 20;

function timeOf(message) {
  const value = message?.sentAt ?? message?.timestamp ?? null;
  if (value === null || value === undefined || value === '') return null;
  const at = Date.parse(value);
  return Number.isFinite(at) ? at : null;
}

function previewOf(message) {
  const text = typeof message?.text === 'string' ? message.text.trim() : '';
  if (!text) return message?.media ? '[非文字消息]' : '';
  return text.length > PREVIEW_CHARS ? `${text.slice(0, PREVIEW_CHARS)}…` : text;
}

// messages: 当前会话已加载的消息（新的在前或后都可以，这里不依赖顺序）
// mark: 上次退出时落盘的水位（{seen, lastCheckedAt}）
// 返回 { total, items }：total 是全部命中数，items 只留前 limit 条给人看。
export function collectRescanFindings(messages, mark, { limit = 5, now = Date.now() } = {}) {
  const list = Array.isArray(messages) ? messages : [];
  const seen = new Set(Array.isArray(mark?.seen) ? mark.seen : []);
  const since = timeOf({ sentAt: mark?.lastCheckedAt });
  // 水位里没有 lastCheckedAt（老版本写的水位）时退化成"最近 7 天"，不然会把几个月前的未答全翻出来。
  const floor = since === null ? (Number.isFinite(now) ? now - 7 * 86_400_000 : null) : since;
  const items = [];
  const counted = new Set();
  let total = 0;
  for (const message of list) {
    if (!message || message.sender !== 'incoming') continue;
    if (typeof message.id !== 'string' || seen.has(message.id)) continue;
    // 页面里同一条消息可能出现两次（虚拟列表重叠渲染），按 id 只算一条。
    if (counted.has(message.id)) continue;
    const at = timeOf(message);
    // 只认最后一次核对之后到达的。更早的属于陈年未答，不在重扫范围里，否则每次重启都会翻旧账。
    if (floor !== null && at !== null && at <= floor) continue;
    total += 1;
    counted.add(message.id);
    if (items.length < limit) items.push({ id: message.id, at: message.sentAt ?? message.timestamp ?? null, preview: previewOf(message) });
  }
  return { total, items };
}

// 多个会话的命中合并成一句人话。两个数都为零时也要说清楚"扫了但没漏"。
export function formatRescan({ contacts = 0, findings = 0, uncertain = 0, failed = 0 } = {}) {
  const parts = [`已重扫 ${contacts} 个会话`];
  parts.push(findings > 0 ? `发现 ${findings} 条未回复的入站消息` : '未发现漏掉的入站消息');
  if (uncertain > 0) parts.push(`${uncertain} 条发送未确认（已转人工核对）`);
  if (failed > 0) parts.push(`${failed} 个会话没能读到（下次轮询继续）`);
  return {
    contacts, findings, uncertain, failed,
    message: `${parts.join('，')}。未自动补发：补发要过发送资格闸门，强杀时那份证据已丢失。`,
  };
}
