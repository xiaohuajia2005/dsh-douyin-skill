// 主动问候的复读防护。
//
// 只看「逐字重复」这一种，不判语义、不判相似：问候本来就是寒暄，语义相近很正常，
// 但把三天前那句原话一字不改地再发一遍，对方一眼就能看出是机器在复读。
// 所以这里只做规范化后完全相等才拦，宁可漏拦也不误杀。

// 归一化：全半角统一、去掉标点/空白/表情。中文没有词边界，只能靠字符序列比。
const DROP = /[\s\u3000-\u303f\uff00-\uffef!-/:-@[-`{-~]/gu;

export function normalizeForRepeat(text) {
  return String(text ?? '')
    .normalize('NFKC')
    .replace(/\p{Extended_Pictographic}/gu, '')
    .replace(DROP, '')
    .toLowerCase();
}

// 太短的话（“嗯”“哈哈”“好”）本来就会反复说，拦下来反而不自然。
export const REPEAT_MIN_LENGTH = 4;

export function recentOutgoingTexts(messages, limit = 30) {
  const list = Array.isArray(messages) ? messages : [];
  return list
    .filter(message => message && message.sender === 'outgoing' && typeof message.text === 'string' && message.text.trim())
    .slice(-Math.max(1, limit))
    .map(message => message.text.trim());
}

// 返回 texts 里逐字重复了 recent 的那些原句；保持入参顺序与原文，方便日志直接给人看。
export function repeatedTexts(texts, recent) {
  const seen = new Set((Array.isArray(recent) ? recent : []).map(normalizeForRepeat).filter(value => value.length >= REPEAT_MIN_LENGTH));
  if (!seen.size) return [];
  return (Array.isArray(texts) ? texts : []).filter(text => {
    const key = normalizeForRepeat(text);
    return key.length >= REPEAT_MIN_LENGTH && seen.has(key);
  });
}

// 同一天同一个会话，复读最多给这么多次机会；到了就当天不再问候，避免每 5 分钟白花一次模型调用。
export const REPEAT_ATTEMPTS_PER_DAY = 2;

export function repeatSkipStep(entry, day, cap = REPEAT_ATTEMPTS_PER_DAY) {
  const limit = Math.max(1, Number(cap) || REPEAT_ATTEMPTS_PER_DAY);
  const usable = entry && typeof entry === 'object' && entry.day === day && Number.isInteger(entry.count) && entry.count > 0 ? entry.count : 0;
  const count = usable + 1;
  return { day, count, gaveUp: count >= limit, attempt: count };
}

// 今天这个会话是否已经因为复读放弃了（跳过时用，不读不写文件）。
export function repeatGaveUp(entry, day, cap = REPEAT_ATTEMPTS_PER_DAY) {
  const limit = Math.max(1, Number(cap) || REPEAT_ATTEMPTS_PER_DAY);
  return Boolean(entry && typeof entry === 'object' && entry.day === day && entry.gaveUp === true && Number(entry.count) >= limit);
}
