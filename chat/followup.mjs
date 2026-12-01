// 2026-12-01：补答——上一条回复是在没有画面证据时敷衍过去的，事后补一句。
//
// 现场（12-01 21:09，皖江哈士奇）：机器人 21:08:18 自己分享了一条作品，对方问「这是啥古怪的东西」，
// 21:09:36 回了「我这边只看到封面，具体没看清诶，你讲下关键那部分」。这句发出去以后就没人管了。
//
// 为什么现有补答接不住：`catchUpEligible()` 只认「对方发来、已读未回」的尾消息（`last.sender === 'incoming'`）。
// 这里尾消息是**自己**那条敷衍回复，所以既不补答、也不会再碰——会话就停在「我让你讲一下」上。
//
// 判定刻意收得很窄：只认「把画面缺失说出口」的那几句话术，且必须能找到那条分享卡片（否则无从补起）。

export const FOLLOWUP = { maxAgeMs: 60 * 60_000, maxAttempts: 1 };

// 措辞太泛会被普通闲聊误伤，只收「我这边没画面」这一类。
export const DUD_REPLY_PATTERN = /只看到封面|没看清|看不清|看不到内容|没看到(?:画面|内容)|只能看到(?:封面|标题)/;

const textOf = value => (typeof value?.text === 'string' ? value.text : '');
const atOf = value => Date.parse(value?.nativeCreatedAt || value?.sentAt || '');

// 只看不写：返回这一轮该不该补答、补哪条，调用方自己决定采样与发送。
export function followUpCandidate({ messages = [], mark = null, now = Date.now(), maxAgeMs = FOLLOWUP.maxAgeMs, maxAttempts = FOLLOWUP.maxAttempts } = {}) {
  if (!Array.isArray(messages) || messages.length < 2 || !Number.isFinite(now)) return null;
  const tail = messages.at(-1);
  if (!tail || tail.sender !== 'outgoing') return null;
  const dudText = textOf(tail);
  if (!DUD_REPLY_PATTERN.test(dudText)) return null;
  const at = atOf(tail);
  if (!Number.isFinite(at)) return null;
  const age = now - at;
  if (age < 0 || age > maxAgeMs) return null;
  const record = mark?.followUp;
  if (record && record.messageId === tail.id && (record.handled === true || (Number(record.attempts) || 0) >= maxAttempts)) return null;
  const earlier = messages.slice(0, -1);
  // 往前找最近那条分享卡片：没有它就没有「补答哪个作品」这回事。
  const card = [...earlier].reverse().find(item => item?.media?.type === 'shared-work' && typeof item.media.videoId === 'string' && item.media.videoId) || null;
  if (!card) return null;
  // 对方当时问的那句，用来把话接回去；找不到也允许补，只是提示词里少一句。
  const question = [...earlier].reverse().find(item => item.sender === 'incoming' && textOf(item).trim()) || null;
  return {
    reply: tail,
    card,
    question,
    videoId: card.media.videoId,
    age,
    dudText: dudText.trim().slice(0, 200),
  };
}

// 补答专用的提示词。要点：不许道歉、不许再提「没看清」，只讲现在真看到的。
export function followUpGuard({ dudText, question } = {}) {
  const quoted = typeof dudText === 'string' && dudText.trim() ? `「${dudText.trim().slice(0, 120)}」` : '上一条';
  const asked = typeof question === 'string' && question.trim() ? `对方当时问的是「${question.trim().slice(0, 80)}」。` : '';
  return '\n\n【补答】你上一条回复是' + quoted + '，那是没有看到画面时敷衍过去的。' + asked
    + '现在你已经确认过这个作品的内容了：补一句自然的话把话头接回来，像忽然想起来那样，只说你现在真看到的东西，1 到 2 句。'
    + '不要道歉，不要提「刚才没看清 / 之前没看到 / 只看到封面」，也不要解释自己为什么说错了；不要重新打招呼，不要重复对方说过的话。';
}
