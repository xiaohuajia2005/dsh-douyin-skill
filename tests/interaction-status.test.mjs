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
  status: 'paused', reason, lastCheckedAt: iso(-800_000),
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

test('P2 安静会话等下一轮补读（200 秒）算正常；超过 10 分钟补读周期 + 余量才报延迟', () => {
  // 2026-12-21 A 方向：安静会话靠每 10 分钟一次的 catchUpDue 复查，单会话 200 秒未轮到是正常的。
  const waiting = run({ contacts: [contact('conv:a', { lastCheckedAt: iso(-200_000) })] });
  assert.equal(waiting.online, true);
  assert.equal(waiting.label, '在线 · 等待消息');
  // 12 分钟（> 10 分钟 catchUp + 2 分钟余量）都没有任何成功读取，才维持"消息检查延迟"。
  const stale = run({ contacts: [contact('conv:a', { lastCheckedAt: iso(-800_000) })] });
  assert.equal(stale.online, false);
  assert.equal(stale.label, '消息检查延迟');
  assert.equal(stale.reason, '尚未及时完成许可会话检查，暂不能确认在线。');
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
  // 60 秒全扫 + 5 个会话 × 12 秒余量 = 120 秒，再给一轮半的余量 → 180 秒。
  // 旧的「8 秒/会话、上限 100 秒」口径会把正常轮询判成延迟。
  const contacts = ['a', 'b', 'c', 'd', 'e'].map(id => contact(`conv:${id}`, { lastCheckedAt: iso(-115_000) }));
  const presence = run({ contacts });
  assert.equal(presence.online, true, '115 秒还在正常周期内');
  assert.equal(presence.label, '在线 · 等待消息');
});

test('P8 现场那个 132 秒：一轮末尾才轮到的会话不算停摆', () => {
  // 12-14 22:17 实测：五个会话在跑，最老的 2885af 到了 132 秒（扫描顺序靠前、这轮还没轮到）。
  // 这时判定必须仍是"在线"，否则用户隔一会儿就看到一句"尚未及时完成许可会话检查"。
  const contacts = ['a', 'b', 'c', 'd', 'e'].map(id => contact(`conv:${id}`, { lastCheckedAt: iso(-132_000) }));
  const presence = run({ contacts });
  assert.equal(presence.online, true, '132 秒是正常排队，不是故障');
  assert.equal(presence.label, '在线 · 等待消息');
});

test('P9 但整轮真的停住时仍要报：五个会话都旧到 13 分钟就不算在线', () => {
  // 2026-12-21 A 方向：最近一次成功读取超过 catchUp 周期 + 2 分钟余量（720 秒）才算停摆。
  const contacts = ['a', 'b', 'c', 'd', 'e'].map(id => contact(`conv:${id}`, { lastCheckedAt: iso(-800_000) }));
  const presence = run({ contacts });
  assert.equal(presence.online, false);
  assert.equal(presence.label, '消息检查延迟');
});

test('P10 只有一个会话被长期漏掉仍算异常：3 个会话时 400 秒在轮转内，23 分钟后才报', () => {
  // 3 个会话的轮转周期 = 10 分钟 × ceil(3/2) = 20 分钟，+ 2 分钟余量 = 22 分钟。
  const normal = run({ contacts: [
    contact('conv:a', { lastCheckedAt: iso(-5_000) }),
    contact('conv:b', { lastCheckedAt: iso(-400_000) }),
    contact('conv:c', { lastCheckedAt: iso(-4_000) }),
  ] });
  assert.equal(normal.online, true, '400 秒还在 3 个会话的正常轮转周期内');
  const missed = run({ contacts: [
    contact('conv:a', { lastCheckedAt: iso(-5_000) }),
    contact('conv:b', { lastCheckedAt: iso(-1_400_000) }),
    contact('conv:c', { lastCheckedAt: iso(-4_000) }),
  ] });
  assert.equal(missed.online, false, '单条会话超过轮转周期 + 余量还没轮到要看得见');
  assert.equal(missed.label, '消息检查延迟');
});

test('P12 现场复现：6 位好友中安静的几位 10–20 分钟未轮到，不应报延迟', () => {
  const ages = [-619_000, -2_000, -20_000, -16_000, -1_215_000, -1_225_000];
  const contacts = ages.map((age, index) => contact(`conv:${index}`, { lastCheckedAt: iso(age) }));
  const presence = run({ contacts });
  assert.equal(presence.online, true, '6 个会话轮转周期 30 分钟，20 分钟的安静会话是正常的');
  assert.equal(presence.label, '在线 · 等待消息');
});

test('P13 6 个会话但整整 13 分钟没有任何成功读取 → 仍然报消息检查延迟', () => {
  const contacts = ['a', 'b', 'c', 'd', 'e', 'f'].map(id => contact(`conv:${id}`, { lastCheckedAt: iso(-800_000) }));
  const presence = run({ contacts });
  assert.equal(presence.online, false);
  assert.equal(presence.label, '消息检查延迟');
});

test('P14 6 个会话里有一条超过轮转 + 余量（33 分钟）还没轮到 → 报消息检查延迟', () => {
  const contacts = ['a', 'b', 'c', 'd', 'e', 'f'].map((id, index) => contact(`conv:${id}`, { lastCheckedAt: iso(index === 0 ? -2_000_000 : -5_000) }));
  const presence = run({ contacts });
  assert.equal(presence.online, false, '单条会话被长期漏掉要看得见');
  assert.equal(presence.label, '消息检查延迟');
});

test('P11 好友互动总开关关闭不再把回复判成离线（2026-12-15 第四轮）', () => {
  const presence = interactionPresence({
    chat: chat({ contacts: [contact('conv:a')] }),
    modelReady: true,
    now: NOW,
    friend: { policy: { enabled: false }, enabled: false, status: 'disabled' },
  });
  assert.equal(presence.online, true, '回复轮询只认 reply 总开关 + chat-policy.enabled');
  assert.equal(presence.label, '在线 · 等待消息');
});
