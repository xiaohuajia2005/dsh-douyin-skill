// ============================================================
// 面板"在线状态"的判定（2026-12-14）
//
// 现场：自动回复重启后（本地 21:51）每个会话的轮询都在会话检查里抛
// "discovered is not defined"，水位停在重启那一刻，面板一直显示
// "尚未及时完成许可会话检查，暂不能确认在线"。
// 这句话只说"检查没跟上"，没说"检查崩了"，用户没法判断是慢还是坏了。
//
// 这里钉三件事：
//   P1 水位新鲜 → 照旧报在线，不吃新逻辑；
//   P2 水位过期且最近没有报错 → 维持原来的"消息检查延迟"；
//   P3 水位过期且最近一次暂停来自代码级异常 → 报"消息检查出错"并带上原因；
//   P4 报错之后重启过（service.started）→ 旧报错作废，不误报。
// ============================================================
import test from 'node:test';
import assert from 'node:assert/strict';
import { interactionPresence } from '../interaction-status.mjs';

const NOW = Date.parse('2026-12-14T14:00:00.000Z');
const iso = (offsetMs) => new Date(NOW + offsetMs).toISOString();

const contact = (id, extra = {}) => ({
  id, status: 'ready', lastCheckedAt: iso(-10_000), reason: '',
  unanswered: [], recovery: { pendingManualCount: 0, requiresUserAction: false, autoPendingCount: 0, autoRetryCount: 0 }, ...extra,
});
// 现场那五个会话的形态：被暂停，但 autoBacklog 还挂着重试额度，所以仍在许可会话里参与检查。
const pausedWithBacklog = (id, reason, extra = {}) => contact(id, {
  status: 'paused', reason, lastCheckedAt: iso(-140_000),
  recovery: { pendingManualCount: 0, requiresUserAction: false, autoPendingCount: 20, autoRetryCount: 20 },
  ...extra,
});

const chat = ({ contacts = [], events = [], fullScanSeconds = 60 } = {}) => ({
  running: true,
  worker: { alive: true, heartbeatAt: iso(-1_000) },
  policy: { allowlist: contacts.map(item => ({ id: item.id })) },
  contacts,
  events,
  fullScanSeconds,
  recovery: { pendingManualCount: 0, requiresUserAction: false, autoPendingCount: 0, autoRetryCount: 0 },
});

const run = (overrides = {}) => interactionPresence({ chat: chat(overrides), modelReady: true, now: NOW });

test('P1 水位新鲜时照旧在线，页面上还是那句等待消息', () => {
  const presence = run({ contacts: [contact('conv:a'), contact('conv:b')] });
  assert.equal(presence.online, true);
  assert.equal(presence.label, '在线 · 等待消息');
  assert.equal(presence.reason, '正在检查许可好友与群聊的新消息。');
});

test('P2 水位过期但没有报错：维持"消息检查延迟"', () => {
  
  // 只有一个许可会话时阈值是 72 秒（60 秒全扫 + 12 秒余量），取 140 秒一定过期。
  const presence = run({ contacts: [contact('conv:a', { lastCheckedAt: iso(-140_000) })] });
  assert.equal(presence.online, false);
  assert.equal(presence.label, '消息检查延迟');
  assert.equal(presence.reason, '尚未及时完成许可会话检查，暂不能确认在线。');
});

test('P3 水位过期且最近一次暂停是代码级异常：报出错并把原因带出来', () => {
  const presence = run({
    contacts: [pausedWithBacklog('conv:a', 'discovered is not defined')],
    events: [
      { at: iso(-60_000), type: 'contact.paused', message: 'discovered is not defined' },
      { at: iso(-50_000), type: 'contact.paused', message: 'discovered is not defined' },
    ],
  });
  assert.equal(presence.label, '消息检查出错');
  assert.match(presence.reason, /上一轮在会话检查里报错停住/);
  assert.match(presence.reason, /discovered is not defined/, '原因要带出来，否则用户还是不知道哪里坏了');
});

test('P4 报错之后重启过：旧报错作废，退回普通"延迟"提示', () => {
  const presence = run({
    contacts: [pausedWithBacklog('conv:a', 'discovered is not defined')],
    events: [
      { at: iso(-60_000), type: 'contact.paused', message: 'discovered is not defined' },
      { at: iso(-30_000), type: 'service.started', message: '已建立现有消息基线。' },
    ],
  });
  assert.equal(presence.label, '消息检查延迟');
});

test('P5 业务性暂停（未取得新到达资格）不算代码异常，不冒充"出错"', () => {
  const presence = run({
    contacts: [pausedWithBacklog('conv:a', '新消息尚未取得可靠的新到达资格，联系人已暂停。')],
    events: [{ at: iso(-60_000), type: 'contact.paused', message: '新消息尚未取得可靠的新到达资格，联系人已暂停。' }],
  });
  assert.equal(presence.label, '消息检查延迟');
});

test('P6 十年前的报错不翻旧账：超过十分钟的异常按下不表', () => {
  const presence = run({
    contacts: [pausedWithBacklog('conv:a', 'discovered is not defined')],
    events: [{ at: iso(-11 * 60_000), type: 'contact.paused', message: 'discovered is not defined' }],
  });
  assert.equal(presence.label, '消息检查延迟');
});

test('P7 串行读取留出的余量：五个会话时 115 秒仍在阈值内', () => {
  // 60 秒全扫 + 5 个会话 × 12 秒余量 = 120 秒。旧的「8 秒/会话、上限 100 秒」口径会把 115 秒
  // 判成延迟，而 12-14 实测最老会话就到过 97 秒，正常轮询很容易擦到边。
  const contacts = ['a', 'b', 'c', 'd', 'e'].map(id => contact(`conv:${id}`, { lastCheckedAt: iso(-115_000) }));
  const presence = run({ contacts });
  assert.equal(presence.online, true, '115 秒还在正常周期内');
  assert.equal(presence.label, '在线 · 等待消息');
});
