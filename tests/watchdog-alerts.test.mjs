// 2026-12-25：看门狗告警 → Agent 接管（agent-alerts）测试
// 锁：去重/节流、ack 后不重复、严重升级重新提醒、恢复后清除、限频、失败重试、消息格式、实时监听、CLI alerts/ack、Agent 选择。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  dispatchAlerts, ackAlerts, listAlerts, readAlertState, readAlertConfig, alertConfigPath,
  buildAlertMessage, collectActiveItems, planDueAlerts, pickAlertAgent, DEFAULT_ALERT_CONFIG,
} from '../watchdog-alerts.mjs';
import { startWatchdog } from '../watchdog.mjs';
import { runCli } from '../watchdog-cli.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'watchdog-alerts-'));
const T0 = Date.parse('2026-12-25T11:00:00Z');

function report({ findingSeverity = 'warn', detail = '大肥鱼说“我刚画了小鱼”，但本轮没有工具结果或观看记录支持这个动作。', coverage = 'warn' } = {}) {
  return {
    version: '1', generatedAt: new Date(T0).toISOString(), day: '2026-12-25', status: 'warn', counts: { critical: 0, warn: 2, ok: 1 },
    checks: [
      { id: 'greeting_coverage', status: coverage, title: '今日问候覆盖', summary: '今日 6 位好友：已联系 4、未联系 2（KANA！、用户007）', evidence: ['未联系：KANA！', '未联系：用户007'] },
      { id: 'service_health', status: 'ok', title: '服务健康', summary: '运行正常', evidence: ['pid 29900'] },
    ],
    findings: findingSeverity ? [{ code: 'SELF_ACTION_CLAIM', severity: findingSeverity, checkId: 'media_evidence', title: '未经证据支持的自我行为断言', detail, evidence: ['msg:a5abdca7: 你不是说你画的吗'], messageId: 'msg:a5abdca7', videoId: '7703186095219035402' }] : [],
    dataWarnings: [], limitations: [],
  };
}

test('A1 首次上报：一轮合并 warn/critical 成一条 followup 式消息并登记活动告警', async () => {
  const dir = tmp(); const sent = [];
  const out = await dispatchAlerts({ stateDir: dir, report: report(), now: T0, send: async (payload) => { sent.push(payload); return { ok: true, agentId: 'lead-1' }; } });
  assert.equal(out.sent, true); assert.equal(out.reason, 'sent'); assert.equal(out.active, 2); assert.equal(out.due.length, 2);
  assert.equal(sent.length, 1);
  const msg = sent[0].message;
  assert.match(msg, /抖音看门狗实时告警/); assert.match(msg, /需要你接管/);
  assert.match(msg, /greeting_coverage/); assert.match(msg, /SELF_ACTION_CLAIM/);
  assert.match(msg, /msg:a5abdca7/); assert.match(msg, /--id a_[0-9a-f]{12}/); assert.match(msg, /watchdog-cli\.mjs/);
  assert.match(msg, /不是用户发来的新要求/);
  const state = readAlertState(dir);
  const active = Object.values(state.alerts);
  assert.equal(active.length, 2);
  for (const a of active) { assert.equal(a.notifyCount, 1); assert.equal(a.lastNotifiedAt, new Date(T0).toISOString()); assert.equal(a.status, 'open'); }
  assert.equal(state.lastAgent, 'lead-1'); assert.equal(state.sends.length, 1); assert.equal(state.lastNotifiedAt, new Date(T0).toISOString());
});

test('A2/A3 重复运行先静默，到 repeatMs 才再次提醒（notifyCount 递增）', async () => {
  const dir = tmp(); let sends = 0; const send = async () => { sends++; return { ok: true }; };
  await dispatchAlerts({ stateDir: dir, report: report(), now: T0, send });
  const again = await dispatchAlerts({ stateDir: dir, report: report(), now: T0 + 30_000, send });
  assert.equal(again.sent, false); assert.equal(again.reason, 'nothing-due'); assert.equal(sends, 1);
  const later = await dispatchAlerts({ stateDir: dir, report: report(), now: T0 + DEFAULT_ALERT_CONFIG.repeatMs + 1, send });
  assert.equal(later.sent, true); assert.equal(later.due.length, 2); assert.equal(sends, 2);
  const state = readAlertState(dir);
  assert.deepEqual(Object.values(state.alerts).map(a => a.notifyCount), [2, 2]);
});

test('A4 ack 单条后只提醒剩下的；--all 后全部不再提醒', async () => {
  const dir = tmp(); const sent = []; const send = async (p) => { sent.push(p); return { ok: true }; };
  await dispatchAlerts({ stateDir: dir, report: report(), now: T0, send });
  const list = listAlerts(dir);
  const finding = list.active.find(a => a.code === 'SELF_ACTION_CLAIM');
  assert.ok(finding && finding.id.startsWith('a_'));
  const ack = ackAlerts({ stateDir: dir, id: finding.id, note: '已在会话里向用户说明是玩笑', now: T0 + 1000 });
  assert.equal(ack.ok, true); assert.equal(ack.acked, 1);
  const out = await dispatchAlerts({ stateDir: dir, report: report(), now: T0 + DEFAULT_ALERT_CONFIG.repeatMs + 2000, send });
  assert.equal(out.sent, true); assert.equal(out.due.length, 1); assert.equal(out.due[0].code, 'CHECK_WARN');
  assert.doesNotMatch(sent[1].message, /SELF_ACTION_CLAIM/); assert.match(sent[1].message, /greeting_coverage/);
  const all = ackAlerts({ stateDir: dir, all: true, note: '本轮已全部核实', now: T0 + 4000 });
  assert.equal(all.ok, true); assert.equal(all.acked, 2);
  const quiet = await dispatchAlerts({ stateDir: dir, report: report(), now: T0 + 2 * DEFAULT_ALERT_CONFIG.repeatMs + 5000, send });
  assert.equal(quiet.sent, false); assert.equal(quiet.reason, 'nothing-due');
  assert.equal(listAlerts(dir).active.every(a => a.status === 'acked'), true);
});

test('A5 已 ack 的告警升级为 critical 时重新提醒（一次）', async () => {
  const dir = tmp(); let sends = 0; const send = async () => { sends++; return { ok: true }; };
  await dispatchAlerts({ stateDir: dir, report: report({ findingSeverity: 'warn' }), now: T0, send });
  ackAlerts({ stateDir: dir, all: true, note: '先按低风险处理', now: T0 + 500 });
  const out = await dispatchAlerts({ stateDir: dir, report: report({ findingSeverity: 'critical' }), now: T0 + 60_000, send });
  assert.equal(out.sent, true); assert.equal(out.due.length, 1); assert.equal(out.due[0].code, 'SELF_ACTION_CLAIM'); assert.equal(out.due[0].severity, 'critical');
  assert.equal(sends, 2);
  const quiet = await dispatchAlerts({ stateDir: dir, report: report({ findingSeverity: 'critical' }), now: T0 + 61_000, send });
  assert.equal(quiet.sent, false);
  const st = Object.values(readAlertState(dir).alerts).find(a => a.code === 'SELF_ACTION_CLAIM');
  assert.equal(st.ackedSeverity, 'warn'); assert.equal(st.notifyCount, 2); assert.equal(st.status, 'acked');
});

test('A6 异常消失自动 resolve；之后再次出现视为新告警重新提醒', async () => {
  const dir = tmp(); let sends = 0; const send = async () => { sends++; return { ok: true }; };
  await dispatchAlerts({ stateDir: dir, report: report(), now: T0, send });
  const clean = { ...report(), status: 'ok', checks: report().checks.map(c => ({ ...c, status: 'ok' })), findings: [] };
  const resolved = await dispatchAlerts({ stateDir: dir, report: clean, now: T0 + 1000, send });
  assert.equal(resolved.resolved.length, 2); assert.equal(resolved.sent, false);
  assert.equal(Object.keys(readAlertState(dir).alerts).length, 0);
  assert.equal(readAlertState(dir).history.filter(h => h.action === 'resolved').length, 2);
  const back = await dispatchAlerts({ stateDir: dir, report: report(), now: T0 + 2000, send });
  assert.equal(back.sent, true); assert.equal(back.due.length, 2); assert.equal(sends, 2);
});

test('A7 每小时上限：超出后限频不标记已通知，窗口滑过后补发', async () => {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, 'watchdog'), { recursive: true });
  fs.writeFileSync(alertConfigPath(dir), JSON.stringify({ maxPerHour: 1, repeatMs: 60_000 }));
  let sends = 0; const send = async () => { sends++; return { ok: true }; };
  await dispatchAlerts({ stateDir: dir, report: report(), now: T0, send });
  const blocked = await dispatchAlerts({ stateDir: dir, report: report(), now: T0 + 60_001, send });
  assert.equal(blocked.sent, false); assert.equal(blocked.reason, 'rate-limited'); assert.equal(sends, 1);
  assert.equal(Object.values(readAlertState(dir).alerts)[0].notifyCount, 1, '限频的那次不能记成已通知');
  const afterWindow = await dispatchAlerts({ stateDir: dir, report: report(), now: T0 + 3_600_001, send });
  assert.equal(afterWindow.sent, true); assert.equal(sends, 2);
  assert.equal(readAlertState(dir).sends.length, 1);
});

test('A8 上报失败：记录 lastError、不标记已通知，下一轮自动重试', async () => {
  const dir = tmp();
  const failed = await dispatchAlerts({ stateDir: dir, report: report(), now: T0, send: async () => { throw new Error('agents inbox full'); } });
  assert.equal(failed.sent, false); assert.equal(failed.reason, 'send-failed'); assert.match(failed.error, /agents inbox full/);
  let st = readAlertState(dir);
  assert.match(st.lastError.message, /agents inbox full/); assert.equal(st.sends.length, 0);
  assert.equal(Object.values(st.alerts).every(a => a.lastNotifiedAt === null && a.notifyCount === 0), true);
  const retry = await dispatchAlerts({ stateDir: dir, report: report(), now: T0 + 10_000, send: async () => ({ ok: true, agentId: 'lead-2' }) });
  assert.equal(retry.sent, true); st = readAlertState(dir);
  assert.equal(st.lastError, null); assert.equal(st.lastAgent, 'lead-2');
  assert.equal(Object.values(st.alerts).every(a => a.notifyCount === 1), true);
});

test('A9 配置：enabled=false 或 minSeverity=critical 时不发 warn；无 send 时记 send-failed', async () => {
  const dir1 = tmp();
  fs.mkdirSync(path.join(dir1, 'watchdog'), { recursive: true });
  fs.writeFileSync(alertConfigPath(dir1), JSON.stringify({ enabled: false }));
  let sends = 0;
  const off = await dispatchAlerts({ stateDir: dir1, report: report(), now: T0, send: async () => { sends++; return { ok: true }; } });
  assert.equal(off.enabled, false); assert.equal(off.reason, 'disabled'); assert.equal(sends, 0);

  const dir2 = tmp();
  fs.mkdirSync(path.join(dir2, 'watchdog'), { recursive: true });
  fs.writeFileSync(alertConfigPath(dir2), JSON.stringify({ minSeverity: 'critical' }));
  const onlyCrit = await dispatchAlerts({ stateDir: dir2, report: report({ findingSeverity: 'warn' }), now: T0, send: async () => { sends++; return { ok: true }; } });
  assert.equal(onlyCrit.active, 0); assert.equal(onlyCrit.sent, false); assert.equal(sends, 0);
  const crit = await dispatchAlerts({ stateDir: dir2, report: report({ findingSeverity: 'critical' }), now: T0, send: async () => { sends++; return { ok: true }; } });
  assert.equal(crit.sent, true); assert.equal(crit.due.length, 1);

  const dir3 = tmp();
  const noSend = await dispatchAlerts({ stateDir: dir3, report: report(), now: T0 });
  assert.equal(noSend.reason, 'send-failed'); assert.match(readAlertState(dir3).lastError.message, /未配置 Agent 上报通道/);
});

test('A10 消息格式：长详情/证据被截断，包含报告路径与 ack 用法', async () => {
  const dir = tmp();
  const detail = '非常长的告警详情'.repeat(60);
  const r = report({ detail });
  const items = collectActiveItems(r);
  const config = { ...DEFAULT_ALERT_CONFIG };
  const msg = buildAlertMessage({ stateDir: dir, report: r, due: items, now: T0, config });
  assert.ok(msg.includes('…')); assert.ok(!msg.includes(detail)); assert.ok(msg.length < 4000);
  assert.match(msg, /watchdog-latest\.json/); assert.match(msg, /watchdog-latest\.md/); assert.match(msg, /--all --note/);
  assert.match(msg, /30 分钟/); assert.match(msg, /每小时最多 6 条/);
  const state = { alerts: {} };
  assert.equal(planDueAlerts({ active: items, state: { alerts: Object.fromEntries(items.map(i => [i.id, { lastNotifiedAt: new Date(T0).toISOString(), ackedAt: null }])) }, config, now: T0 + 1000 }).length, 0);
  assert.equal(planDueAlerts({ active: items, state: { alerts: Object.fromEntries(items.map(i => [i.id, { lastNotifiedAt: new Date(T0).toISOString(), ackedAt: null }])) }, config, now: T0 + config.repeatMs + 1 }).length, 2);
});

test('A11 选择接收告警的 Agent：优先 sessionId，跳过子代理，其次选较新的 root', () => {
  const mk = (id, extra = {}) => ({ id, followup() {}, ...extra });
  const a = mk('lead-old', { session: { id: 'lead-old', updatedAt: '2026-12-01T00:00:00Z' } });
  const b = mk('lead-new', { session: { id: 'lead-new', updatedAt: '2026-12-25T00:00:00Z' } });
  const sub = mk('child', { parentId: 'lead-old', session: { updatedAt: '2026-12-26T00:00:00Z' } });
  const noFollowup = { id: 'x', session: { updatedAt: '2026-12-27T00:00:00Z' } };
  assert.equal(pickAlertAgent({ agents: [a, b, sub, noFollowup] }).id, 'lead-new');
  assert.equal(pickAlertAgent({ agents: [a, b, sub], sessionId: 'lead-old' }).id, 'lead-old');
  assert.equal(pickAlertAgent({ agents: [noFollowup] }), null);
  assert.equal(pickAlertAgent({ agents: [] }), null);
});

test('A12 实时监测：状态文件一变更就触发 onReport（无需等 10 分钟），停止后不再触发', async () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'chat-events.jsonl'), JSON.stringify({ at: new Date().toISOString(), type: 'service.started' }) + '\n');
  const calls = [];
  const handle = startWatchdog({ stateDir: dir, onReport: (r) => calls.push(r), initialDelayMs: 600_000, pollMs: 600_000, debounceMs: 80, isPidAlive: () => true });
  try {
    // 启动后真实追加一行事件（fs.watch 监视的是启动之后的变化），应在防抖后秒级触发。
    await new Promise(r => setTimeout(r, 60));
    fs.appendFileSync(path.join(dir, 'chat-events.jsonl'), JSON.stringify({ at: new Date().toISOString(), type: 'message.received' }) + '\n');
    const t0 = Date.now();
    while (calls.length === 0 && Date.now() - t0 < 4000) await new Promise(r => setTimeout(r, 50));
    assert.ok(calls.length >= 1, '文件变化后应在秒级触发 onReport');
    assert.ok(calls[0].report && calls[0].report.day, 'onReport 收到完整 runWatchdog 结果');
    handle.stop();
    const before = calls.length;
    await new Promise(r => setTimeout(r, 100));
    fs.appendFileSync(path.join(dir, 'chat-events.jsonl'), JSON.stringify({ at: new Date().toISOString(), type: 'message.received' }) + '\n');
    await new Promise(r => setTimeout(r, 450));
    assert.equal(calls.length, before, 'stop 后 fs.watch 已关闭，不应再回调');
  } finally { handle.stop(); }
});

test('A13 CLI：alerts --json 查看活动告警；ack --all --note 确认；无需模型', async () => {
  const dir = tmp();
  await dispatchAlerts({ stateDir: dir, report: report(), now: Date.now(), send: async () => ({ ok: true, agentId: 'lead' }) });
  const out1 = [];
  assert.equal(await runCli(['alerts', '--json'], { stateDirOverride: dir, stdout: (s) => out1.push(s) }), 0);
  const summary = JSON.parse(out1.join(''));
  assert.equal(summary.active.length, 2);
  assert.equal(summary.active.some(a => a.code === 'SELF_ACTION_CLAIM'), true);
  assert.equal(summary.config.enabled, true);
  const out2 = [];
  assert.equal(await runCli(['ack', '--all', '--note', '已核验，均为已知'] , { stateDirOverride: dir, stdout: (s) => out2.push(s) }), 0);
  const ack = JSON.parse(out2.join(''));
  assert.equal(ack.ok, true); assert.equal(ack.acked, 2);
  const st = readAlertState(dir);
  assert.equal(Object.values(st.alerts).every(a => a.status === 'acked' && a.ackNote === '已核验，均为已知' && a.ackedBy === 'agent'), true);
  const out3 = [];
  assert.equal(await runCli(['ack'], { stateDirOverride: dir, stdout: (s) => out3.push(s) }), 1);
});
