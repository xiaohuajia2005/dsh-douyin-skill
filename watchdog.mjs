// watchdog.mjs —— 大肥鱼会话质量看门狗（只读状态 / 只写自己的 watchdog 目录）
// 2026-12-25 首版。设计原则：
//   1) 规则优先、零模型调用：服务健康、问候覆盖、交付不确定、媒体证据链、自我行为断言、未知附件误读、重复回复。
//   2) 只读插件状态（watermarks / events / ledger / coverage / summary index / locks），绝不改配置、不发送消息、不自动重试。
//   3) 产出可读日报（Markdown + HTML + JSON），人工复核命令把结论落 watchdog/reviews.jsonl。
// 参考概念（不是代码依赖）：deepEval 的 hallucination/answer relevancy 指标、Ragas 的 faithfulness/context precision、
// NeMo Guardrails 的 fact-checking guardrail、Langfuse 的 trace/score/dataset、promptfoo 的断言式 eval。
import fs from 'node:fs';
import path from 'node:path';

export const WATCHDOG_VERSION = '1';
export const WATCHDOG_DIR_NAME = 'watchdog';
export const SHANGHAI_OFFSET_MS = 8 * 3_600_000;
const HOUR = 3_600_000;
const MIN = 60_000;

// ───────────────────────── 时间与日期（04:00 日界，Asia/Shanghai 无夏令时） ─────────────────────────
export function dayKey(ms, startHour = 4) {
  const h = ((Number(startHour) || 0) % 24 + 24) % 24;
  return new Date(Number(ms) - h * HOUR + SHANGHAI_OFFSET_MS).toISOString().slice(0, 10);
}
export function dayStartMs(ms, startHour = 4) {
  const h = ((Number(startHour) || 0) % 24 + 24) % 24;
  const label = dayKey(ms, h);
  return Date.parse(label + 'T00:00:00Z') + h * HOUR - SHANGHAI_OFFSET_MS;
}
export function auditDeadlineMs(ms, { dayStartHour = 4, auditHour = 22 } = {}) {
  return dayStartMs(ms, dayStartHour) + (Number(auditHour) - Number(dayStartHour)) * HOUR;
}
export function parseTime(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value !== 'string') return NaN;
  // 只接受完整日期时间；"16:42"、"56分钟前"、"昨天 16:33" 这类相对时间解析不了，不猜。
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(value.trim())) return NaN;
  const t = Date.parse(value);
  return Number.isFinite(t) ? t : NaN;
}
export function localStamp(ms) {
  return new Date(Number(ms) + SHANGHAI_OFFSET_MS).toISOString().slice(5, 16).replace('T', ' ');
}

// ───────────────────────── 读取状态（全部容错，损坏不抛错） ─────────────────────────
export function readJsonSafe(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
export function readJsonlSafe(file, { maxLines = 8000 } = {}) {
  try {
    const text = fs.readFileSync(file, 'utf8');
    const lines = text.split(/\r?\n/).filter(Boolean);
    const slice = lines.length > maxLines ? lines.slice(-maxLines) : lines;
    const out = [];
    for (const line of slice) { try { out.push(JSON.parse(line)); } catch { /* 单行损坏跳过 */ } }
    return out;
  } catch { return []; }
}
export function defaultPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error?.code === 'EPERM'; }
}

export function collectSnapshot({ stateDir, now = Date.now(), dayStartHour = 4 } = {}) {
  const dir = stateDir;
  const files = {
    policy: path.join(dir, 'chat-policy.json'),
    watermarks: path.join(dir, 'chat-watermarks.json'),
    coverage: path.join(dir, 'greet-coverage.json'),
    audit: path.join(dir, 'greet-audit.json'),
    proactiveConfig: path.join(dir, 'proactive-chat.json'),
    proactiveState: path.join(dir, 'proactive-chat-state.json'),
    lock: path.join(dir, 'chat-loop.lock'),
    browser: path.join(dir, '..', 'control', 'browser.json'),
    ledger: path.join(dir, 'share-ledger.json'),
    summaries: path.join(dir, 'video-summary-index.json'),
    inboundShares: path.join(dir, 'chat-inbound-shares.json'),
    events: path.join(dir, 'chat-events.jsonl'),
  };
  const warnings = [];
  const read = (key, fallback) => {
    if (!fs.existsSync(files[key])) return fallback;
    const value = readJsonSafe(files[key], undefined);
    if (value === undefined) { warnings.push(`状态文件损坏或不可读：${path.basename(files[key])}`); return fallback; }
    return value ?? fallback;
  };
  const events = readJsonlSafe(files.events);
  return {
    stateDir: dir,
    now,
    dayStartHour,
    day: dayKey(now, dayStartHour),
    windowStartMs: dayStartMs(now, dayStartHour),
    policy: read('policy', null),
    watermarks: read('watermarks', { contacts: {} }),
    coverage: read('coverage', null),
    audit: read('audit', null),
    proactiveConfig: read('proactiveConfig', {}),
    proactiveState: read('proactiveState', { contacts: {} }),
    lock: read('lock', null),
    browser: read('browser', null),
    ledger: read('ledger', { operations: [] }),
    summaries: read('summaries', { works: {} }),
    inboundShares: read('inboundShares', { items: [] }),
    events,
    warnings,
  };
}

// ───────────────────────── 规则：P0 服务健康 ─────────────────────────
export function checkService(snapshot, { isPidAlive = defaultPidAlive, now = snapshot.now, staleSec = 180 } = {}) {
  const evidence = [];
  const suggestions = [];
  const lock = snapshot.lock;
  let status = 'ok';
  if (!lock || typeof lock !== 'object') {
    status = 'critical';
    evidence.push('chat-loop.lock 不存在（状态目录里没有回复循环的锁记录）');
    suggestions.push('确认自动回复开关处于开启状态，并在设置页重新启动自动回复；若刚重启，等插件自动恢复后再看心跳。');
  } else {
    const alive = isPidAlive(lock.pid);
    const heartbeatMs = Date.parse(lock.heartbeatAt || '');
    const ageSec = Number.isFinite(heartbeatMs) ? Math.round((now - heartbeatMs) / 1000) : null;
    evidence.push(`chat-loop.lock pid=${lock.pid} status=${lock.status ?? '未知'} heartbeat=${lock.heartbeatAt ?? '缺失'}${ageSec === null ? '' : `（${ageSec}s 前）`} pid存活=${alive}`);
    if (lock.status !== 'running') {
      status = 'critical';
      evidence.push(`锁状态不是 running：${lock.status}`);
      suggestions.push('回复循环已停止或被暂停，检查 chat-events 最近的 service.stopped / service.deferred 事件。');
    }
    if (ageSec === null || ageSec > staleSec) {
      status = 'critical';
      evidence.push(`心跳超过 ${staleSec}s 未刷新${ageSec === null ? '（心跳时间缺失）' : `（${ageSec}s）`}`);
      suggestions.push('回复循环可能卡死或进程已退出；先查 chat-events 最近事件，再重启自动回复。');
    }
    if (!alive) {
      status = 'critical';
      evidence.push(`锁里的 pid=${lock.pid} 不存在`);
    }
  }
  const browser = snapshot.browser;
  if (!browser || !isPidAlive(browser.pid)) {
    if (status === 'ok') status = 'warn';
    evidence.push(`专用浏览器宿主不可用：browser.json ${browser ? `pid=${browser.pid} 不在运行` : '不存在'}`);
    suggestions.push('专用抖音浏览器未运行或宿主已退出；打开一次专用抖音窗口（停在消息页）后确认回复循环的心跳恢复。');
  } else {
    evidence.push(`专用浏览器宿主 pid=${browser.pid} port=${browser.port ?? '?'} ready=${browser.ready === true}`);
  }
  return { id: 'service_health', title: '回复循环与专用浏览器健康', layer: 'P0', status, summary: status === 'ok' ? '回复循环心跳正常，浏览器宿主在线' : '回复循环或浏览器宿主异常', evidence, suggestions };
}

// ───────────────────────── 规则：P0 每日问候覆盖与提前预警 ─────────────────────────
export function checkCoverage(snapshot, { now = snapshot.now, dayStartHour = snapshot.dayStartHour, auditHour = 22 } = {}) {
  const day = dayKey(now, dayStartHour);
  const allow = Array.isArray(snapshot.policy?.allowlist) ? snapshot.policy.allowlist.filter(item => item && item.isGroup !== true) : [];
  const total = allow.length;
  const coverage = snapshot.coverage && snapshot.coverage.day === day ? snapshot.coverage : null;
  const cfg = snapshot.proactiveConfig || {};
  const gapMin = Number(cfg.minGapMinutes) > 0 ? Number(cfg.minGapMinutes) : 20;
  const pollMin = 5; // runProactiveChat 最小检查间隔 300000ms
  const deadline = auditDeadlineMs(now, { dayStartHour, auditHour });
  const minutesLeft = Math.max(0, (deadline - now) / MIN);
  const contacted = coverage ? Math.max(0, Number(coverage.contacted) || 0) : 0;
  const greeted = (coverage?.greeted || []).map(item => item.name || item.id).filter(Boolean);
  const replied = (coverage?.replied || []).map(item => item.name || item.id).filter(Boolean);
  const missed = (coverage?.missed || []);
  const missingNames = missed.map(item => item.name || item.id).filter(Boolean);
  const remaining = Math.max(0, total - contacted);
  const afterAudit = now >= deadline;
  const evidence = [];
  const suggestions = [];
  let status = 'ok';

  evidence.push(`日界 ${dayStartHour}:00 · 今日 ${day} · 名单 ${total} 人 · 已联系 ${contacted} 人（问候 ${greeted.length}、回复 ${replied.length}）${missingNames.length ? ` · 未联系：${missingNames.join('、')}` : ''}`);
  evidence.push(`覆盖文件：${snapshot.coverage ? `${snapshot.coverage.day} ${snapshot.coverage.updatedAt || ''}` : '不存在'}；proactive-chat 配置：minGapMinutes=${gapMin}，enabled=${cfg.enabled !== false}，scenes.staleGreet=${cfg.scenes?.staleGreet}`);
  evidence.push(`距 ${auditHour}:00 审计还有 ${minutesLeft.toFixed(1)} 分钟；按每次检查 ${pollMin} 分钟 + 每次间隔 ${gapMin} 分钟估算，剩 ${remaining} 人最低还需约 ${remaining <= 1 ? 0 : Math.round((remaining - 1) * (pollMin + gapMin) + pollMin)} 分钟`);

  if (snapshot.proactiveConfig?.enabled === false) {
    status = 'warn';
    evidence.push('proactive-chat.json enabled=false，主动问候当前关闭');
    suggestions.push('若今天需要全覆盖，在设置里开启主动问候；否则关闭期间告警仅供参考。');
  }
  if (!coverage) {
    if (total > 0) { status = 'warn'; evidence.push('今天还没有覆盖记录文件（可能还没到第一次主动问候检查）'); }
  }
  if (afterAudit) {
    const audit = snapshot.audit && snapshot.audit.day === day ? snapshot.audit : null;
    if (coverage && missed.length > 0) {
      status = 'critical';
      evidence.push(`审计时间已过，仍有 ${missed.length} 位好友未联系：${missingNames.join('、')}`);
      suggestions.push('查看这些好友的 missed[].reason（如 idle、not-yet、replyPending、stale-incoming），对可重试项人工决定是否补问候；看门狗不会自动重发。');
    } else if (audit && Number(audit.total) > 0 && (audit.missed || []).length > 0) {
      status = 'critical';
      evidence.push(`greet-audit.json 记录了 ${audit.missed.length} 位未联系：${(audit.missed || []).map(item => item.name || item.id).join('、')}`);
    } else if (!audit && now - deadline > 5 * MIN) {
      status = status === 'ok' ? 'warn' : status;
      evidence.push('审计时间已过 5 分钟，但还没有 greet-audit.json 记录');
      suggestions.push('检查 chat-service 是否仍在运行，22:00 审计是否被重启打断。');
    } else if (coverage && coverage.summary) {
      evidence.push(`审计结果：${coverage.summary}`);
    }
  } else if (remaining > 0) {
    const estMinutes = remaining <= 1 ? 0 : Math.round((remaining - 1) * (pollMin + gapMin) + pollMin);
    if (estMinutes > minutesLeft) {
      status = 'critical';
      evidence.push(`按当前间隔，剩余 ${remaining} 人预计赶不上 ${auditHour}:00 全覆盖（需约 ${estMinutes} 分钟，仅剩 ${minutesLeft.toFixed(0)} 分钟）`);
      suggestions.push('这是可提前发现的覆盖风险：可临时降低 minGapMinutes（如设为 5 或更小）或提高检查频率；看门狗只告警，不自动改配置。');
    } else if (estMinutes > minutesLeft * 0.6) {
      status = 'warn';
      evidence.push(`时间偏紧：剩余 ${remaining} 人约需 ${estMinutes} 分钟，距审计 ${minutesLeft.toFixed(0)} 分钟`);
      suggestions.push('留意后续轮询是否按时发出问候；若服务刚重启或回复占用轮询，建议把 minGapMinutes 调低。');
    }
    if (missed.length > 0) {
      const retryable = missed.filter(item => item.retryable !== false);
      if (status === 'ok') status = 'warn';
      evidence.push(`当前未覆盖：${missed.map(item => `${item.name || item.id}（${item.code || '原因未知'}：${item.reason || ''}，${item.retryable === false ? '本日不再重试' : '下轮可重试'}）`).join('；')}`);
      if (retryable.length === 0) {
        status = 'critical';
        suggestions.push('未覆盖好友全部标记为本日不再重试，今天已无法自动补齐；需要人工决定是否调整场景开关或补发。');
      }
    }
  }
  if (status === 'ok') evidence.push(coverage?.summary || '今日暂无未联系好友');
  return { id: 'greeting_coverage', title: '每日问候覆盖与提前预警', layer: 'P0', status, summary: status === 'ok' ? (coverage?.summary || '覆盖正常') : (afterAudit ? '今日问候覆盖未完成' : '今日问候覆盖存在风险'), evidence, suggestions };
}

// ───────────────────────── 规则：P0 交付不确定与暂停 ─────────────────────────
export function checkOutbound(snapshot, { now = snapshot.now, dayStartHour = snapshot.dayStartHour } = {}) {
  const start = dayStartMs(now, dayStartHour);
  const todays = (snapshot.events || []).filter(e => { const t = parseTime(e?.at); return Number.isFinite(t) && t >= start && t <= now + MIN; });
  const byType = type => todays.filter(e => (e.type || e.event) === type);
  const nameOf = id => {
    const item = (snapshot.policy?.allowlist || []).find(x => x.id === id);
    return item?.name || (id ? String(id).slice(0, 16) : '');
  };
  const uncertain = byType('delivery.uncertain');
  const paused = byType('contact.paused');
  const deferred = todays.filter(e => /^(service|startup)\.(deferred)$/.test(e.type || e.event || ''));
  const browserClosed = byType('message.browser_closed');
  const evidence = [];
  const suggestions = [];
  let status = 'ok';
  if (uncertain.length) {
    status = 'warn';
    evidence.push(`今日 delivery.uncertain ${uncertain.length} 条：${uncertain.slice(-5).map(e => `${localStamp(parseTime(e.at))} ${nameOf(e.recipientId || e.contactId)}`).join('；')}`);
    suggestions.push('这些消息未取得界面回读，插件不会自动重试；请人工在对应会话确认是否已发出，避免漏回或重复。');
  }
  if (paused.length) {
    if (status === 'ok') status = 'warn';
    evidence.push(`今日 contact.paused ${paused.length} 次：${paused.slice(-4).map(e => `${localStamp(parseTime(e.at))} ${nameOf(e.recipientId || e.contactId)}（${e.reason || e.message || '原因见事件'}）`).join('；')}`);
    suggestions.push('会话被暂停通常因为快照不稳定或页面未打开；确认专用浏览器停在消息页，必要时重启自动回复。');
  }
  // 只看「最后一次 service.started 之后」仍出现、且在 15 分钟内的暂缓；服务已恢复时，之前的旧暂缓不再当当前异常。
  const startedTimes = todays.filter(e => (e.type || e.event) === 'service.started').map(e => parseTime(e.at)).filter(Number.isFinite);
  const lastStartedAt = startedTimes.length ? Math.max(...startedTimes) : -Infinity;
  const recentDeferred = deferred.filter(e => { const t = parseTime(e.at); return t > lastStartedAt && now - t <= 15 * MIN; });
  if (recentDeferred.length) {
    status = 'critical';
    evidence.push(`最近 15 分钟仍有 ${recentDeferred.length} 条服务/启动暂缓：${recentDeferred.slice(-3).map(e => `${localStamp(parseTime(e.at))} ${e.type || e.event} ${e.code || ''}`).join('；')}`);
    suggestions.push('回复服务还在等浏览器/消息页或基线核对；打开专用抖音窗口停在消息页，必要时重启 DSH 或自动回复。');
  }
  if (browserClosed.length) {
    if (status === 'ok') status = 'warn';
    evidence.push(`今日 message.browser_closed ${browserClosed.length} 次（最近 ${localStamp(parseTime(browserClosed[browserClosed.length - 1].at))}）`);
  }
  if (!evidence.length) evidence.push(`今日今日事件 ${todays.length} 条；没有交付不确定、会话暂停或服务暂缓记录`);
  return { id: 'outbound_delivery', title: '交付不确定 · 会话暂停 · 服务暂缓', layer: 'P0', status, summary: status === 'ok' ? '今日无交付不确定或服务暂缓' : '存在需要人工核对的交付/暂停记录', evidence, suggestions };
}

// ───────────────────────── 规则：P1 媒体证据链与自我行为断言 ─────────────────────────
const VISUAL_CLAIM = /(画面(里|中)|镜头(里|中)|视频(里|中)|图(里|中|上)|我看到(了)?[^，。！？]{0,10}(画面|视频|镜头|图|穿|站|拿|笑)|(这个|这条|那条)?(视频|片子)(讲|说|演|拍|展示)(了|的)?)/;
const UNKNOWN_MISREAD = /(附件(显示)?(是|为)?未识别|未识别的?(消息)?附件|图(片)?(这边)?(确实)?(还是)?(没|未)显示|没收到[^，。！？]{0,8}(画面|图|照片)|看不到[^，。！？]{0,6}(图|画面|照片))/;
const SELF_ACTION_CLAIM = /(我[^，。！？]{0,10}(画|拍|录|拼|捏|烤|做|写)(了|过)[^，。！？]{0,16}(图|画|照片|视频|作品|小鱼|像素|蛋糕|手工|模型)|(画|拍|做)(歪|好|完|成)了)/;
const normalizeText = text => String(text || '').replace(/\s+/g, ' ').trim();
function nameOfContact(snapshot, id) { return (snapshot.policy?.allowlist || []).find(x => x.id === id)?.name || String(id || '').slice(0, 14); }

export function checkMediaEvidence(snapshot, { now = snapshot.now, dayStartHour = snapshot.dayStartHour } = {}) {
  const start = dayStartMs(now, dayStartHour);
  const contacts = snapshot.watermarks?.contacts || {};
  const events = (snapshot.events || []).filter(e => { const t = parseTime(e?.at); return Number.isFinite(t) && t >= start && t <= now + MIN; });
  const observedByReply = new Map();
  for (const e of events) {
    if ((e.type || e.event) !== 'reply.media_observed') continue;
    const items = Array.isArray(e.items) ? e.items : [];
    observedByReply.set(e.replyMessageId || '', items);
  }
  const isDeepItem = item => item && item.scope !== 'card-metadata-only' && Number(item.frameCount) >= 2;
  const summaryWorks = snapshot.summaries?.works || {};
  const evidence = []; const suggestions = []; const findings = [];
  let status = 'ok';
  const flag = (severity, code, detail, extra) => {
    findings.push({ code, severity, detail, ...extra });
    if (severity === 'critical') status = 'critical';
    else if (severity === 'warn' && status === 'ok') status = 'warn';
    evidence.push(`[${code}] ${detail}`);
  };

  const outMessages = [];
  for (const [contactId, entry] of Object.entries(contacts)) {
    const ctx = Array.isArray(entry?.context) ? entry.context : [];
    for (const m of ctx) {
      if (m?.sender !== 'outgoing') continue;
      const t = parseTime(m.sentAt);
      if (!Number.isFinite(t)) continue; // 相对时间（「56分钟前」等）不判定，避免按错误时间下结论
      if (t < start || t > now + MIN) continue;
      outMessages.push({ contactId, m, t });
    }
  }
  outMessages.sort((a, b) => a.t - b.t);

  // 1) 声称看过画面但没有深读证据
  for (const { contactId, m } of outMessages) {
    const text = normalizeText(m.text);
    if (!text || !VISUAL_CLAIM.test(text)) continue;
    const items = observedByReply.get(m.id) || [];
    if (items.some(isDeepItem)) continue;
    flag('warn', 'VISUAL_CLAIM_WITHOUT_EVIDENCE', `${nameOfContact(snapshot, contactId)} · 回复 ${m.id.slice(0, 18)}… 声称看过画面/视频内容，但今日事件里没有该回复的深度画面观察记录：${text.slice(0, 60)}`, { recipientId: contactId, messageId: m.id, text: text.slice(0, 120) });
  }
  // 2) 未知附件误读（把「未识别的消息附件」占位说成对方/自己发的图看不到）
  for (const { contactId, m } of outMessages) {
    const text = normalizeText(m.text);
    if (!text || !UNKNOWN_MISREAD.test(text)) continue;
    flag('warn', 'UNKNOWN_ATTACHMENT_MISREAD', `${nameOfContact(snapshot, contactId)} · 回复 ${m.id.slice(0, 18)}… 疑似把未识别附件/没显示的画面当话题说给对方：${text.slice(0, 70)}`, { recipientId: contactId, messageId: m.id, text: text.slice(0, 120) });
  }
  // 3) 自我行为断言：没有产物/附件时说自己画了/拍了/做了某件作品
  for (const { contactId, m } of outMessages) {
    const text = normalizeText(m.text);
    if (!text || m.media) continue;
    if (!SELF_ACTION_CLAIM.test(text)) continue;
    flag('warn', 'SELF_ACTION_CLAIM', `${nameOfContact(snapshot, contactId)} · 回复 ${m.id.slice(0, 18)}… 陈述自己完成/搞砸了某件线下创作或动作，消息本身没有对应附件：${text.slice(0, 70)}`, { recipientId: contactId, messageId: m.id, text: text.slice(0, 120) });
  }
  // 4) 自主分享前是否读过：最近 24h 成功的分享账本 op 需要 video-summary-index 摘要或 op.reason 原话
  const ledgerOps = Array.isArray(snapshot.ledger?.operations) ? snapshot.ledger.operations : [];
  for (const op of ledgerOps) {
    if (!['confirmed', 'resolved-confirmed'].includes(op.status)) continue;
    const t = parseTime(op.completedAt || op.startedAt);
    if (!Number.isFinite(t) || t < Math.max(start, now - 24 * HOUR) || t > now + MIN) continue;
    const hasSummary = !!(summaryWorks[op.videoId]?.summary) || !!(op.videoId && summaryWorks[op.videoId]);
    const hasReason = typeof op.reason === 'string' && op.reason.trim().length > 0;
    if (!hasSummary && !hasReason) {
      flag('warn', 'SHARE_WITHOUT_READ_EVIDENCE', `${nameOfContact(snapshot, op.recipientId)} · ${localStamp(t)} 分享了作品 ${op.videoId}（${op.operationId || '无 operationId'}），账本里既没有摘要也没有挑选理由`);
    } else {
      evidence.push(`分享前证据：${nameOfContact(snapshot, op.recipientId)} 分享 ${op.videoId} 有 ${hasSummary ? '摘要' : ''}${hasSummary && hasReason ? '+' : ''}${hasReason ? '理由原话' : ''}`);
    }
  }
  // 5) 好友分享的作品是否读过：最近 24h 入站分享，在今日事件/摘要索引里找不到深读证据时告警
  const inbound = Array.isArray(snapshot.inboundShares?.items) ? snapshot.inboundShares.items : [];
  for (const item of inbound) {
    const t = parseTime(item.at);
    if (!Number.isFinite(t) || t < Math.max(start, now - 24 * HOUR) || t > now + MIN) continue;
    const videoId = item.videoId || '';
    const msgId = item.messageId || '';
    const hasSummary = !!(videoId && summaryWorks[videoId]);
    let deepEvent = false;
    for (const e of events) {
      const type = e.type || e.event || '';
      if (!/media_observed|video_observed/.test(type)) continue;
      if (videoId && JSON.stringify(e).includes(videoId) && /"frameCount":\s*([2-9]|\d{2,})/.test(JSON.stringify(e))) { deepEvent = true; break; }
      if (msgId && JSON.stringify(e).includes(msgId) && /"frameCount":\s*([2-9]|\d{2,})/.test(JSON.stringify(e))) { deepEvent = true; break; }
    }
    if (!hasSummary && !deepEvent) {
      flag('warn', 'INBOUND_SHARE_NOT_WATCHED', `${nameOfContact(snapshot, item.recipientId)} · ${localStamp(t)} 收到好友分享作品 ${videoId || '（videoId 未知）'}，今日事件与摘要索引中未找到深读画面证据（可能未读，或证据在已轮转归档中）`, { recipientId: item.recipientId, videoId, messageId: msgId });
    } else {
      evidence.push(`好友分享已读证据：${nameOfContact(snapshot, item.recipientId)} ${videoId}（${hasSummary ? '摘要索引' : '深读事件'}）`);
    }
  }
  // 6) 重复回复：最近窗口内同一位好友出现完全相同的出站文本
  const seenByContact = new Map();
  for (const { contactId, m } of outMessages) {
    const text = normalizeText(m.text);
    if (text.length < 6) continue;
    const key = contactId + '\u0000' + text;
    const prev = seenByContact.get(key);
    if (prev) flag('warn', 'REPEATED_OUTGOING', `${nameOfContact(snapshot, contactId)} · 出现重复的出站文本「${text.slice(0, 40)}」（${prev.slice(0, 18)}… 与 ${m.id.slice(0, 18)}…）`, { recipientId: contactId, messageId: m.id, text });
    else seenByContact.set(key, m.id);
  }
  if (!evidence.length) evidence.push(`今日有绝对时间出站文本 ${outMessages.length} 条，未发现可规则判定的证据矛盾`);
  evidence.push('局限：仅基于今日 chat-events.jsonl 与可解析时间的消息；语义型幻觉/答非所问需转人工复核或后续抽样审阅。');
  const summary = findings.length ? `发现 ${findings.length} 条需人工核对的线索（${[...new Set(findings.map(f => f.code))].join('、')}）` : '媒体证据链未发现规则可判定的异常';
  if (findings.length) suggestions.push('逐条在会话记录里核实；把确认项通过 watchdog-cli review 记入 reviews.jsonl，高置信规则缺口沉淀为测试或提示词规则（人工审核后上线）。');
  return { id: 'media_evidence', title: '媒体证据链 · 幻觉与自我行为断言', layer: 'P1', status, summary, evidence, suggestions, findings };
}

// ───────────────────────── 汇总与报告 ─────────────────────────
export function buildWatchdogReport(snapshot, { now = snapshot.now, dayStartHour = snapshot.dayStartHour, auditHour = 22, isPidAlive } = {}) {
  const checks = [
    checkService(snapshot, { now, isPidAlive }),
    checkCoverage(snapshot, { now, dayStartHour, auditHour }),
    checkOutbound(snapshot, { now, dayStartHour }),
    checkMediaEvidence(snapshot, { now, dayStartHour }),
  ];
  const counts = { critical: 0, warn: 0, ok: 0 };
  for (const c of checks) counts[c.status] = (counts[c.status] || 0) + 1;
  const status = counts.critical > 0 ? 'critical' : counts.warn > 0 ? 'warn' : 'ok';
  const findings = checks.flatMap(c => (c.findings || []).map(f => ({ ...f, checkId: c.id, title: c.title })));
  return {
    version: WATCHDOG_VERSION,
    generatedAt: new Date(now).toISOString(),
    day: dayKey(now, dayStartHour),
    dayStartHour,
    now,
    status,
    counts,
    checks,
    findings,
    dataWarnings: snapshot.warnings || [],
    limitations: [
      '本报告是规则型看门狗：只读本机状态文件，不调用模型、不发送消息、不修改问候/分享/回复配置。',
      '只覆盖今日 chat-events.jsonl 与可解析绝对时间的 watermark 消息；已轮转的归档事件与相对时间消息未纳入，可能漏报。',
      '语义型幻觉、个性化不足等无法靠模式完全判断，warn/critical 只是人工复核线索，不等于已确认缺陷。',
    ],
  };
}

const HTML_ESCAPE = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, ch => HTML_ESCAPE[ch]);

export function renderMarkdown(report) {
  const label = { critical: '🔴 严重', warn: '🟡 需复核', ok: '🟢 正常' };
  const lines = [
    `# 大肥鱼会话质量看门狗日报 · ${report.day}`,
    '',
    `- 生成时间：${report.generatedAt}（Asia/Shanghai ${localStamp(Date.parse(report.generatedAt))}）`,
    `- 日界：每天 ${String(report.dayStartHour).padStart(2, '0')}:00 起算 · 审计时间 22:00`,
    `- 总体：**${label[report.status] || report.status}**（critical ${report.counts.critical} / warn ${report.counts.warn} / ok ${report.counts.ok}）`,
    '',
    '## 检查项',
  ];
  for (const c of report.checks) {
    lines.push('', `### ${label[c.status] || c.status} · ${c.title}（${c.id}）`, '', c.summary);
    for (const e of c.evidence || []) lines.push(`- ${e}`);
    if (c.suggestions?.length) lines.push('', '**建议**：', ...c.suggestions.map(s => `- ${s}`));
  }
  lines.push('', '## 今日待人工复核清单（watchdog/findings.json）', '');
  if (!report.findings.length) lines.push('- 无');
  else for (const f of report.findings) lines.push(`- [ ] **${f.severity === 'critical' ? '严重' : '待复核'}** \`${f.code}\`：${f.detail}`);
  lines.push('', '## 局限', '');
  for (const item of report.limitations || []) lines.push(`- ${item}`);
  lines.push('', '## 人工复核记录命令', '', '```powershell', `node watchdog-cli.mjs review --day ${report.day} --code SELF_ACTION_CLAIM --message-id msg:... --verdict confirmed --note "确认是编造"`, '```', '');
  return lines.join('\n');
}

export function renderHtml(report) {
  const color = { critical: '#b42318', warn: '#b54708', ok: '#067647' };
  const label = { critical: '严重', warn: '需复核', ok: '正常' };
  const chip = s => `<span class="chip" style="background:${color[s] || '#475467'}">${escapeHtml(label[s] || s)}</span>`;
  const sections = report.checks.map(c => `
    <section class="card">
      <h2>${chip(c.status)} ${escapeHtml(c.title)} <small>${escapeHtml(c.id)} · ${escapeHtml(c.layer)}</small></h2>
      <p class="summary">${escapeHtml(c.summary)}</p>
      <ul>${(c.evidence || []).map(e => `<li>${escapeHtml(e)}</li>`).join('')}</ul>
      ${c.suggestions?.length ? `<div class="suggest"><strong>建议</strong><ul>${c.suggestions.map(s => `<li>${escapeHtml(s)}</li>`).join('')}</ul></div>` : ''}
    </section>`).join('\n');
  const findings = report.findings.length
    ? `<ul class="findings">${report.findings.map(f => `<li><span class="code">${escapeHtml(f.code)}</span> ${escapeHtml(f.detail)}</li>`).join('')}</ul>`
    : '<p class="summary">无</p>';
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>大肥鱼会话质量看门狗日报 · ${escapeHtml(report.day)}</title>
<style>
  body{font-family:"Microsoft YaHei",system-ui,-apple-system,sans-serif;background:#f5f6f8;color:#1d2939;margin:0;padding:24px;line-height:1.65}
  .wrap{max-width:980px;margin:0 auto}
  header{background:#fff;border-radius:16px;padding:22px 26px;box-shadow:0 1px 3px rgba(16,24,40,.08);margin-bottom:18px}
  h1{margin:0 0 8px;font-size:22px}
  .meta{color:#667085;font-size:13px}
  .chip{display:inline-block;color:#fff;border-radius:999px;padding:1px 10px;font-size:12px;vertical-align:middle;margin-right:6px}
  .card{background:#fff;border-radius:14px;padding:16px 22px;box-shadow:0 1px 3px rgba(16,24,40,.07);margin-bottom:14px}
  .card h2{font-size:16px;margin:0 0 6px} .card h2 small{color:#98a2b3;font-weight:400;font-size:12px;margin-left:6px}
  .summary{color:#344054;margin:4px 0 8px}
  ul{margin:6px 0 6px 18px;padding:0} li{margin:3px 0;font-size:14px}
  .suggest{background:#f9fafb;border-radius:10px;padding:8px 12px;margin-top:8px;font-size:13px}
  .findings li{margin:6px 0} .code{font-family:Consolas,monospace;background:#f2f4f7;border-radius:6px;padding:1px 6px;font-size:12px}
  footer{color:#667085;font-size:12px;margin-top:16px}
</style></head><body><div class="wrap">
<header>
  <h1>${chip(report.status)} 大肥鱼会话质量看门狗日报 · ${escapeHtml(report.day)}</h1>
  <div class="meta">生成时间：${escapeHtml(report.generatedAt)}（Asia/Shanghai ${escapeHtml(localStamp(Date.parse(report.generatedAt)))}） · 日界 ${String(report.dayStartHour).padStart(2, '0')}:00 · 审计 22:00 · critical ${report.counts.critical} / warn ${report.counts.warn} / ok ${report.counts.ok}</div>
</header>
${sections}
<section class="card"><h2>今日待人工复核清单</h2>${findings}</section>
<section class="card"><h2>局限</h2><ul>${(report.limitations || []).map(l => `<li>${escapeHtml(l)}</li>`).join('')}</ul></section>
<footer>规则型看门狗：只读状态、不调用模型、不改配置、不自动发送。告警为人工复核线索，不等于已确认缺陷。</footer>
</div></body></html>`;
}

export function watchdogDir(stateDir) { return path.join(stateDir, WATCHDOG_DIR_NAME); }

export function atomicWrite(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, 'utf8');
  fs.renameSync(tmp, file);
}

export function writeReport({ stateDir, report, now = report.now }) {
  const dir = watchdogDir(stateDir);
  const stamp = String(report.day);
  const mdFile = path.join(dir, `watchdog-${stamp}.md`);
  const htmlFile = path.join(dir, `watchdog-${stamp}.html`);
  const latestJson = path.join(dir, 'watchdog-latest.json');
  const latestMd = path.join(dir, 'watchdog-latest.md');
  const findingsFile = path.join(dir, 'findings.json');
  const run = { at: new Date(now).toISOString(), day: report.day, status: report.status, counts: report.counts, findings: report.findings.length, md: mdFile, html: htmlFile };
  atomicWrite(mdFile, renderMarkdown(report));
  atomicWrite(latestMd, renderMarkdown(report));
  atomicWrite(htmlFile, renderHtml(report));
  atomicWrite(latestJson, JSON.stringify(report, null, 2));
  // findings.json 保存当日待复核项（带稳定 id 方便 review 关联）；不删除历史 reviews。
  const findings = (report.findings || []).map((f, i) => ({ id: `${report.day}-${f.checkId || f.check}-${i + 1}`, day: report.day, status: 'pending', ...f }));
  atomicWrite(findingsFile, JSON.stringify({ version: 1, day: report.day, updatedAt: new Date(now).toISOString(), findings }, null, 2));
  atomicWrite(path.join(dir, 'watchdog-runs.jsonl'), JSON.stringify(run) + '\n');
  return { dir, md: mdFile, html: htmlFile, latestJson, latestMd, findingsFile };
}

export function runWatchdog({ stateDir, now = Date.now(), dayStartHour = 4, auditHour = 22, write = true, isPidAlive } = {}) {
  const snapshot = collectSnapshot({ stateDir, now, dayStartHour });
  const report = buildWatchdogReport(snapshot, { now, dayStartHour, auditHour, isPidAlive });
  let files = null;
  if (write) files = writeReport({ stateDir, report, now });
  return { report, files };
}

export function recordReview({ stateDir, day, code, messageId = '', verdict, note = '', reviewer = 'owner', now = Date.now() } = {}) {
  if (!day || !code) throw new Error('review 需要 --day 与 --code。');
  if (!['confirmed', 'false-positive', 'needs-discussion'].includes(verdict)) throw new Error('verdict 只能是 confirmed / false-positive / needs-discussion。');
  const dir = watchdogDir(stateDir);
  fs.mkdirSync(dir, { recursive: true });
  const record = { at: new Date(now).toISOString(), day, code, messageId, verdict, note, reviewer };
  fs.appendFileSync(path.join(dir, 'reviews.jsonl'), JSON.stringify(record) + '\n', 'utf8');
  // 若该 day 的 findings.json 还在，按 code+messageId 标记人工结论（只动 watchdog 自己的文件）。
  const findingsFile = path.join(dir, 'findings.json');
  try {
    const data = JSON.parse(fs.readFileSync(findingsFile, 'utf8'));
    if (data.day === day && Array.isArray(data.findings)) {
      for (const f of data.findings) {
        if (f.code !== code) continue;
        if (messageId && f.messageId !== messageId) continue;
        f.review = { verdict, note, reviewer, at: record.at };
      }
      atomicWrite(findingsFile, JSON.stringify(data, null, 2));
    }
  } catch { /* 复核记录已落 reviews.jsonl，findings 标注失败不影响 */ }
  return record;
}

// ───────────────────────── 插件内实时看门狗 ─────────────────────────
// 2026-12-25 升级：除了定时全量复核，还用 fs.watch 监听 stateDir 里的状态文件变化（事件/水位/覆盖/账本/lock），
// 400ms 防抖后立即跑规则并回调 onReport（由插件转成 Agent 告警）。15s 轮询与 10 分钟定时兜底，不依赖某个事件一定触发。
// 只监听 stateDir 第一层且忽略 watchdog* 自己的产物；watcher/poll 都 unref，不阻止进程退出。
// 2026-12-25：看门狗只跟专用抖音浏览器同生共死。浏览器没运行就不巡检、不产报告、不告警。
function watchdogBrowserOpen(stateDir, isPidAlive) {
  try {
    const control = path.join(stateDir, '..', 'control');
    const state = JSON.parse(fs.readFileSync(path.join(control, 'browser.json'), 'utf8'));
    if (!state || state.ready !== true || !Number.isInteger(state.pid) || state.pid <= 0) return false;
    if (typeof isPidAlive === 'function') return isPidAlive(state.pid) === true;
    try { process.kill(state.pid, 0); return true; } catch { return false; }
  } catch { return false; }
}

export function startWatchdog({ stateDir, intervalMs = 10 * MIN, dayStartHour = 4, auditHour = 22, logger = () => {}, now = () => Date.now(), isPidAlive, initialDelayMs = 2000, onReport = null, watch = true, pollMs = 15_000, debounceMs = 400, requireBrowser = false } = {}) {
  let stopped = false, timer = null, initial = null, running = false, debounceTimer = null, watcher = null;
  let lastLogAt = 0, lastSignature = null, lastPauseLogAt = 0, pausedLogged = false;
  const tick = (trigger = 'manual') => {
    if (stopped || running) return null;
    // 关闭抖音浏览器即停止巡检任务：不写 watchdog 报告、不回调 onReport（也就不会派发 Agent 告警）。
    if (requireBrowser && !watchdogBrowserOpen(stateDir, isPidAlive)) {
      const t = now();
      if (!pausedLogged || t - lastPauseLogAt >= 30 * MIN) {
        try { logger('watchdog.paused', { reason: 'browser-not-running', note: '专用抖音浏览器未运行，跳过本轮巡检，不上报 Agent。' }); } catch { /* 忽略 */ }
        pausedLogged = true; lastPauseLogAt = t;
      }
      return null;
    }
    if (pausedLogged) { pausedLogged = false; try { logger('watchdog.resumed', { note: '专用抖音浏览器已运行，恢复 5 分钟巡检。' }); } catch { /* 忽略 */ } }
    running = true;
    try {
      const result = runWatchdog({ stateDir, now: now(), dayStartHour, auditHour, write: true, isPidAlive });
      const payload = { day: result.report.day, status: result.report.status, counts: result.report.counts, findings: result.report.findings.length, html: result.files?.html || null, trigger };
      const signature = [result.report.day, result.report.status, JSON.stringify(result.report.counts || {}), (result.report.findings || []).map(x => String(x.code || '') + ':' + String(x.messageId || '')).join(',')].join('|');
      const t = now();
      // 日志节流：状态/发现变化时立刻记，否则至多每 10 分钟一条，避免实时监听把日志刷爆。
      if (signature !== lastSignature || !lastLogAt || t - lastLogAt >= 10 * MIN) {
        try { logger('watchdog.report', payload); } catch { /* 日志失败不影响看门狗 */ }
        lastSignature = signature; lastLogAt = t;
      }
      if (typeof onReport === 'function') {
        try {
          const ret = onReport(result);
          if (ret && typeof ret.then === 'function') ret.then(undefined, (error) => { try { logger('watchdog.onReport.error', { message: error?.message || String(error) }); } catch { /* 忽略 */ } });
        } catch (error) { try { logger('watchdog.onReport.error', { message: error?.message || String(error) }); } catch { /* 忽略 */ } }
      }
      return result;
    } catch (error) {
      try { logger('watchdog.error', { message: error?.message || String(error) }); } catch { /* 忽略 */ }
      return null;
    } finally { running = false; }
  };
  const scheduleTick = (trigger = 'watch') => {
    if (stopped) return;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => { debounceTimer = null; tick(trigger); }, Math.max(50, Number(debounceMs) || 400));
    debounceTimer.unref?.();
  };
  if (watch) {
    try {
      watcher = fs.watch(stateDir, { persistent: false }, (_eventType, filename) => {
        const name = filename ? String(filename) : '';
        // 自己写入的 watchdog 目录/产物（watchdog-latest.* / agent-alerts.json / 报告等）不回环触发。
        if (/^watchdog/i.test(name)) return;
        scheduleTick('watch');
      });
      watcher.on?.('error', () => { try { watcher?.close?.(); } catch { /* 忽略 */ } watcher = null; });
    } catch { watcher = null; /* 监听不可用就靠轮询兜底 */ }
  }
  initial = setTimeout(() => tick('initial'), Math.max(0, initialDelayMs));
  initial.unref?.();
  const every = Math.max(1_000, Math.min(Number(pollMs) || 15_000, Number(intervalMs) || 10 * MIN));
  timer = setInterval(() => tick('poll'), every);
  timer.unref?.();
  return {
    tick,
    stop() {
      stopped = true;
      try { clearTimeout(initial); } catch { /* 忽略 */ }
      try { clearInterval(timer); } catch { /* 忽略 */ }
      try { if (debounceTimer) clearTimeout(debounceTimer); } catch { /* 忽略 */ }
      try { watcher?.close?.(); } catch { /* 忽略 */ }
      watcher = null;
    },
  };
}
