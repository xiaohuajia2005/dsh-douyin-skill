// ============================================================
// 常驻任务层 · 主动问候的资格与上下文
//
// 回答两个问题，都是纯计算：
//   1. 现在能不能给这位好友发问候（greetEligibility）
//   2. 发给模型看什么（buildGreetMessages）
//
// 背景（2026-11-24）：问候把最近 12 条对话全文喂给模型，模型看到
// 自己那条半截话就顺着续完，观感成了"问候在回复历史消息"。
// 光判断最后一条的发送者不够 —— 判定对了，上下文照样会带偏。
// 所以这里同时收两处：资格只认本人最后发言，上下文只留对方时效内那条。
// ============================================================

// 问候上下文只看对方 12 小时内的消息。更早的话题一律不提：那不是"最近在聊的事"，
// 是隔天翻旧账。12 小时与 chat-service 里附件新鲜度用的是同一档口径。
export const GREET_CONTEXT_HOURS = 12;

// 补答窗口：对方发来、但一直没回上的尾消息，只在这段时间内算"待补答"。
// 与 chat-catchup.json 的默认 maxAgeHours 同值；chat-service 会用实际配置覆盖。
export const CATCH_UP_MAX_AGE_HOURS = 12;

// 问候资格：最后一条是本人发的、且静置够久 → 普通问候。
//
// 最后一条是对方发的，原本一律让给补答（catch-up）：问候抢过来会变成
// "隔了一小时才回对方上一句"，比不问候更糟。
//
// 2026-11-26 修掉一个双向死锁：补答只认 12 小时内的尾消息，超过窗口就不再补；
// 而问候又把"最后一条是对方"当成永久让路理由。两边一夹，这位好友就永远收不到消息。
// 四文鱼（conv:1c3088）11-24 04:50 发来三条、补答两次都因发送前校验失败没发出去，
// 之后每天问候都被判成"交给补答"，而补答早已超窗 —— 静默了三天。
//
// 现在的分界：内 ≤ 补答窗口 → 仍归补答；超过窗口 → 不再算"待回"，改为换话题重新开口
// （stale-incoming）。这类问候不带旧正文，见 buildGreetMessages 的超窗退化逻辑。
//
// 返回值带上被测量的那条消息（measuredAt / idleHours），调用方据此拼出
// "最后一条本人发出：11-26 21:53，距今 0.3 小时"这种可自证的话。
export function greetEligibility({ sender, at, now, minIdleHours, catchUpMaxAgeHours } = {}) {
  const lastAt = Date.parse(String(at ?? ''));
  const current = Number.isFinite(now) ? now : Date.now();
  const idle = Number.isFinite(Number(minIdleHours)) ? Math.max(0, Number(minIdleHours)) : 0;
  const catchUp = Number.isFinite(Number(catchUpMaxAgeHours)) && Number(catchUpMaxAgeHours) > 0 ? Number(catchUpMaxAgeHours) : CATCH_UP_MAX_AGE_HOURS;
  const measured = { measuredAt: Number.isFinite(lastAt) ? lastAt : null, idleHours: Number.isFinite(lastAt) ? Math.max(0, (current - lastAt) / 3_600_000) : null, minIdleHours: idle };

  if (sender !== 'outgoing' && sender !== 'incoming') {
    return { ok: false, code: 'direction', reason: '最后一条消息方向不明，不发问候。', ...measured, minIdleHours: null };
  }
  // 时间不可信时不猜。未来时间戳同样不可信 —— 用它算出的"静置很久"是假的。
  if (!Number.isFinite(lastAt) || lastAt > current) {
    return { ok: false, code: 'unknown-time', reason: '最后一条消息没有可信时间，不发问候。', measuredAt: null, idleHours: null, minIdleHours: null };
  }

  const hours = (current - lastAt) / 3_600_000;
  if (sender === 'incoming') {
    if (hours <= catchUp) {
      return { ok: false, code: 'incoming', reason: '对方还有话没回，交给补答。', ...measured, catchUpHours: catchUp };
    }
    // 超窗：不再算"待回"，但也不是普通问候 —— 调用方据此换成"重新开口"的开场。
    return {
      ok: true,
      code: 'stale-incoming',
      reason: `对方最后一条在 ${hours.toFixed(1)} 小时前，已超补答窗口 ${catchUp} 小时，改为换话题重新开口。`,
      ...measured,
      catchUpHours: catchUp,
    };
  }

  if (hours < idle) {
    return { ok: false, code: 'idle', reason: `最后一条只静置 ${hours.toFixed(1)} 小时，未到 ${idle} 小时。`, ...measured };
  }
  return { ok: true, code: 'greet', reason: '', ...measured };
}

// 跳过原因要能自证：说清是哪一条、什么时候、隔了多久。
// 只写「静置 X 小时」时，读的人无从判断量的是今天还是昨天的消息 —— 2026-11-26 就因此
// 把昨天的跳过记录当成当下的判定，以为"昨天发的消息只隔了几小时"。
// stamp 由调用方按本机时区格式化（纯函数不碰 Intl，方便单测）。
export function describeGreetSkip(eligibility, { sender, stamp, precision } = {}) {
  const who = sender === 'outgoing' ? '本人发出' : sender === 'incoming' ? '对方发来' : '方向不明';
  const head = stamp ? `最后一条${who}：${stamp}` : `最后一条${who}，时间不可用`;
  const estimate = precision === 'day' ? '（只有日期没有时刻，按当天最晚估算）' : '';
  const hours = Number.isFinite(eligibility?.idleHours) ? eligibility.idleHours.toFixed(1) : null;
  switch (eligibility?.code) {
    case 'idle': return `${head}，距今 ${hours} 小时，未到 ${eligibility.minIdleHours} 小时${estimate}。`;
    case 'incoming': return `${head}；对方还有话没回，交给补答。`;
    case 'stale-incoming': return `${head}，距今 ${hours} 小时，已超过补答窗口；改为换话题重新开口。`;
    case 'direction': return `${head}；方向不明，不发问候。`;
    case 'unknown-time': return `${head}；没有可信时间，不发问候。`;
    default: return `${head}；${eligibility?.reason || '不发问候。'}`;
  }
}

// 问候上下文：只保留"对方最近一条、且在时效内"的消息。
// 不带本人发过的话 —— 最后一条常常是半截话，喂进去模型就会接着续完。
// 防复读不依赖这里：调用方另有 avoidTexts（最近出站原话），那才是逐字比对的依据。
export function buildGreetMessages(messages, { now, maxAgeHours = GREET_CONTEXT_HOURS } = {}) {
  const list = Array.isArray(messages) ? messages.filter(item => item && typeof item === 'object') : [];
  if (!list.length) return [];
  const current = Number.isFinite(now) ? now : Date.now();
  const hours = Number.isFinite(Number(maxAgeHours)) && Number(maxAgeHours) > 0 ? Number(maxAgeHours) : GREET_CONTEXT_HOURS;
  const cutoff = current - hours * 3_600_000;
  const fresh = list.filter(item => {
    if (item.sender !== 'incoming') return false;
    const at = Date.parse(String(item.sentAt ?? item.timestamp ?? ''));
    return Number.isFinite(at) && at >= cutoff;
  });
  if (fresh.length) return [fresh.at(-1)];
  // 时效内没有对方消息时，回复链路仍要求上下文非空，所以保留最后一条的结构，
  // 但把正文、附件、引用全部剥掉：留着正文就是在让模型接几天前的旧话。
  const last = list.at(-1);
  return [{ ...last, text: '', media: undefined, reference: undefined }];
}

// 平台自己的系统提示（例如「我们已互相关注，可以开始聊天了」）不是对方说的话。
// 不识别它的话，新好友会被当成「对方还有话没回」：问候让给补答，补答又接不住
// 系统提示，结果要一直等到 12 小时补答窗口过去才收到第一句问候。
export function isPlatformNotice(text) {
  return /我们已互相关注|已互相关注|可以开始聊天了/.test(String(text ?? ''));
}

// 2026-12-16：主动问候改成滚动 24 小时窗口（按真实发送时间戳，不按自然日计数）。
// 1) 上次主动问候距现在未满 24 小时 → 不再问候（好友没回复时自然也就 24 小时内不重复）；
// 2) 最后一条是本人发出、好友还没回复且未满 24 小时 → 不重复出击。
// 好友回复后由正常回复链路及时答复，这层只负责「主动问候」的间隔。
export const PROACTIVE_GREET_INTERVAL_HOURS = 24;

export function proactiveIntervalGate({ lastSentAt, lastSender, lastMessageAt, now, intervalHours = PROACTIVE_GREET_INTERVAL_HOURS } = {}) {
  const current = Number.isFinite(now) ? now : Date.now();
  const hours = Number.isFinite(Number(intervalHours)) && Number(intervalHours) > 0 ? Number(intervalHours) : PROACTIVE_GREET_INTERVAL_HOURS;
  const span = hours * 3_600_000;
  const sentAt = Date.parse(String(lastSentAt ?? ''));
  if (Number.isFinite(sentAt) && current - sentAt < span) {
    return { ok: false, code: 'greeted-recently', reason: `上次主动问候未满 ${hours} 小时，本轮不重复问候。`, measuredAt: sentAt };
  }
  if (lastSender === 'outgoing') {
    const replyAt = Date.parse(String(lastMessageAt ?? ''));
    if (Number.isFinite(replyAt) && current - replyAt < span) {
      return { ok: false, code: 'awaiting-reply', reason: `最后一条是本人发出且好友尚未回复，${hours} 小时内不重复问候。`, measuredAt: replyAt };
    }
  }
  return { ok: true };
}
