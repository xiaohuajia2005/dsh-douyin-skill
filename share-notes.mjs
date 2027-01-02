// 出站分享卡片的「当时为什么分享」证据。
//
// 现场（2026-12-01 21:08，皖江哈士奇）：机器人刷到一条鲸鱼作品，主动分享出去，
// 30 秒后对方问「这是啥古怪的东西」，机器人回「我这边只看到封面，具体没看清诶」。
// 原因是回复侧把「自己刚发出去的分享卡片」也算成「对方分享、但我没有画面采样」的证据缺口，
// 于是模型被要求只能承认看到封面。
//
// 这里只负责从分享账本里捞出那次分享的原话；判定和提示词拼装在 chat-agent 里做。
// 账本损坏、字段缺失一律当作没有证据，不阻断回复。

const EVIDENCE_STATUSES = new Set(['confirmed', 'resolved-confirmed']);
const MAX_REASON = 200;

const text = value => (typeof value === 'string' ? value.trim() : '');
const videoIdOf = value => (typeof value === 'string' && /^\d{1,64}$/.test(value) ? value : null);

function operationsOf(ledger) {
  if (!ledger || typeof ledger !== 'object' || Array.isArray(ledger)) return [];
  const list = Array.isArray(ledger.operations) ? ledger.operations : [];
  return list.filter(item => item && typeof item === 'object' && !Array.isArray(item));
}

// 同一作品可能分享过多次（含失败重试）。按完成时间取最近一次真正发出去的，
// 失败（not-sent / uncertain）不算证据——机器人不能拿没发出去的那次当「我给你看过」。
export function shareReasons(ledger, { recipientId } = {}) {
  const byVideo = new Map();
  for (const item of operationsOf(ledger)) {
    if (!EVIDENCE_STATUSES.has(item.status)) continue;
    const videoId = videoIdOf(item.videoId);
    if (!videoId) continue;
    if (recipientId && item.recipientId !== recipientId) continue;
    const reason = text(item.reason).slice(0, MAX_REASON);
    if (!reason) continue;
    const at = Date.parse(item.completedAt || item.startedAt || '');
    const stamp = Number.isFinite(at) ? at : 0;
    const previous = byVideo.get(videoId);
    if (!previous || stamp >= previous.stamp) byVideo.set(videoId, { stamp, reason, messageId: text(item.messageId) || null });
  }
  const out = new Map();
  for (const [videoId, value] of byVideo) out.set(videoId, { videoId, reason: value.reason, messageId: value.messageId, at: value.stamp });
  return out;
}

// 只返回「本轮上下文里确实存在的那几张自己分享的卡片」，按消息顺序，最多 3 条。
function messageTime(message) {
  for (const key of ['timestamp', 'sentAt', 'nativeCreatedAt', 'createdAt']) {
    const value = Date.parse(message?.[key] || '');
    if (Number.isFinite(value)) return value;
  }
  return NaN;
}

export function ownShareNotes({ ledger, messages, recipientId } = {}) {
  const reasons = shareReasons(ledger, { recipientId });
  if (!reasons.size) return [];
  const list = Array.isArray(messages) ? messages : [];
  const seen = new Set();
  const notes = [];
  // 已经有 DOM videoId 的出站卡片先占住对应账本，避免被时间匹配重复认领。
  const claimed = new Set();
  for (const message of list) {
    if (message?.sender !== 'outgoing' || message?.media?.type !== 'shared-work') continue;
    const id = videoIdOf(message.media.videoId);
    if (id) claimed.add(id);
  }
  for (const message of list) {
    if (message?.sender !== 'outgoing') continue;
    if (message?.media?.type !== 'shared-work') continue;
    let videoId = videoIdOf(message.media.videoId);
    let found = videoId ? reasons.get(videoId) : null;
    // 2026-12-22：原生转发卡片 DOM 上 videoId 为空，只带作者/封面。
    // 账本里若没回填 messageId（收据核对失败时），用同一收件人、5 分钟内的完成时间就近认领，
    // 只认本轮上下文里真实存在的那张出站卡片，拿不到就当作没有证据。
    if (!found && !videoId) {
      const ts = messageTime(message);
      let best = null, bestDiff = Infinity;
      for (const candidate of reasons.values()) {
        if (claimed.has(candidate.videoId)) continue;
        if (candidate.messageId && candidate.messageId === message.id) { best = candidate; bestDiff = -1; break; }
        if (!Number.isFinite(ts) || !Number.isFinite(candidate.at) || candidate.messageId) continue;
        const diff = Math.abs(candidate.at - ts);
        if (diff <= 5 * 60_000 && diff < bestDiff) { best = candidate; bestDiff = diff; }
      }
      if (best) { found = best; videoId = best.videoId; claimed.add(videoId); }
    }
    if (!videoId || !found || seen.has(videoId)) continue;
    seen.add(videoId);
    notes.push({ videoId, reason: found.reason, messageId: message.id || found.messageId });
    if (notes.length >= 3) break;
  }
  return notes;
}
