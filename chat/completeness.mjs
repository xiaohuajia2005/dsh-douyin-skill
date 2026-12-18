// chat/completeness.mjs ── 2026-12-16
// 回复前的「消息完整性」语义判断：抖音私信里对方常把一句话拆成几条连续发送。
// 先让模型判断对方当前这组待回复消息是不是已经表达完整；未完整则先等。
// 任何异常（无通道/超时/格式不对）都按「完整」降级，宁可正常回复也不静默丢消息。

export const COMPLETENESS_WAIT_MS = 60_000;
export const COMPLETENESS_TIMEOUT_MS = 9_000;

export const COMPLETENESS_SYSTEM = [
  '你是私信回复前的「消息完整性检查」环节。对方在抖音私信里经常把一句话拆成好几条连续发送。',
  '请根据最近对话上下文，判断对方当前这组待回复消息是否已经表达完整，还是很可能还有下文没发完。',
  '判断规则：',
  '1. 只有明确像「话没说完」才判 incomplete=true：停在连接词、逗号、省略号、破折号、冒号后面；停在「我跟你说」「你猜怎么着」「然后」「就是」「但是」「所以」「首先」「第一」这类引子或连接词后；半句话缺谓语/宾语；列举未结束；明显被截断。',
  '2. 大多数日常短句即使很短也算完整（「在吗」「干嘛呢」「好的」「嗯」「哈哈」「晚安」「知道了」「行」）。不要因为短就判未完整。',
  '3. 纯表情包、图片、分享视频、语音本身不需要文字补全，默认完整；除非配的文字明显没说完。',
  '4. 拿不准时判 incomplete=false。宁可直接回复，也不要无谓等待。',
  '5. 不要续写、不要替对方补全、不要评价内容，只做判断。',
  '只输出一行 JSON，不要 Markdown 或解释：{"incomplete":false,"confidence":0.9,"reason":"不超过30字"}',
].join('\n');

const mediaBrief = (media) => {
  if (!media || typeof media !== 'object') return null;
  const brief = { type: typeof media.type === 'string' ? media.type.slice(0, 40) : null };
  if (typeof media.title === 'string' && media.title.trim()) brief.title = media.title.trim().slice(0, 200);
  if (typeof media.label === 'string' && media.label.trim()) brief.label = media.label.trim().slice(0, 80);
  return brief;
};

const messageView = (message) => {
  const view = {
    from: message?.sender === 'outgoing' ? '我' : '对方',
    text: typeof message?.text === 'string' ? message.text.trim().slice(0, 1000) : '',
  };
  const media = mediaBrief(message?.media);
  if (media) view.media = media;
  if (typeof message?.nativeCreatedAt === 'string' && message.nativeCreatedAt) view.createdAt = message.nativeCreatedAt;
  return view;
};

export function hasJudgeableText(messages = [], pendingIds = []) {
  if (!Array.isArray(messages) || !Array.isArray(pendingIds) || !pendingIds.length) return false;
  const pending = new Set(pendingIds);
  return messages.some(item => pending.has(item?.id) && typeof item?.text === 'string' && item.text.trim().length > 0);
}

export function buildCompletenessInput({ conversation, messages = [], pendingIds = [] } = {}) {
  const pending = new Set(Array.isArray(pendingIds) ? pendingIds : []);
  const safe = Array.isArray(messages) ? messages : [];
  const pendingRows = safe.filter(item => pending.has(item?.id)).map(messageView).slice(-30);
  const contextRows = safe.filter(item => !pending.has(item?.id)).map(messageView).slice(-10);
  return JSON.stringify({
    contactName: typeof conversation?.displayName === 'string' ? conversation.displayName.slice(0, 80) : '',
    isGroup: conversation?.isGroup === true,
    pendingMessages: pendingRows,
    recentContext: contextRows,
    now: new Date().toISOString(),
  });
}

export function parseCompletenessDecision(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  let text = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  const first = text.indexOf('{'), last = text.lastIndexOf('}');
  if (first < 0 || last <= first) return null;
  text = text.slice(first, last + 1);
  let parsed;
  try { parsed = JSON.parse(text); } catch { return null; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  let incomplete;
  if (typeof parsed.incomplete === 'boolean') incomplete = parsed.incomplete;
  else if (typeof parsed.complete === 'boolean') incomplete = !parsed.complete;
  else return null;
  const confidence = Number.isFinite(parsed.confidence) ? Math.min(1, Math.max(0, parsed.confidence)) : null;
  const reason = typeof parsed.reason === 'string' ? parsed.reason.trim().slice(0, 120) : '';
  return { incomplete, complete: !incomplete, confidence, reason };
}

// 语义未完整 + 等待期内对方没有新消息 → 到点按已收到的内容回复，不再把消息扣着。
export function completenessWaitState({ hold, now = Date.now() } = {}) {
  if (!hold || !Array.isArray(hold.ids) || !hold.ids.length) return { active: false, expired: false, ids: [] };
  const deadline = Date.parse(hold.deadlineAt || '');
  if (!Number.isFinite(deadline)) return { active: false, expired: true, ids: [...hold.ids] };
  const expired = now >= deadline;
  return { active: !expired, expired, ids: [...hold.ids], deadlineAt: hold.deadlineAt, waitMs: hold.waitMs || COMPLETENESS_WAIT_MS };
}
