// tests/watchdog.test.mjs —— 会话质量看门狗（只读规则 + 日报 + 人工复核）
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  dayKey, dayStartMs, auditDeadlineMs, parseTime, collectSnapshot, checkService, checkCoverage, checkOutbound, checkMediaEvidence,
  buildWatchdogReport, writeReport, renderMarkdown, renderHtml, escapeHtml, runWatchdog, recordReview, startWatchdog, watchdogDir,
} from '../watchdog.mjs';
import { runCli } from '../watchdog-cli.mjs';

const now = Date.parse('2026-12-25T19:00:00+08:00'); // 上海 19:00
const MIN = 60_000;
const makeDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'douyin-watchdog-'));
const writeJson = (dir, name, value) => fs.writeFileSync(path.join(dir, name), JSON.stringify(value));
const allow = names => ({ allowlist: names.map((name, i) => ({ id: 'conv:' + String(i + 1).repeat(8), name, isGroup: false })) });
function baseState(over = {}) {
  const dir = makeDir();
  const state = {
    'chat-policy.json': allow(['好友A', '好友B', '好友C', '好友D', '好友E', '好友F']),
    'chat-watermarks.json': { version: 1, contacts: {} },
    'proactive-chat.json': { version: 1, enabled: true, minGapMinutes: 20, scenes: { greet: true, staleGreet: true } },
    'proactive-chat-state.json': { version: 1, contacts: {} },
    'chat-loop.lock': { pid: 4242, runId: 'r', heartbeatAt: new Date(now - 30_000).toISOString(), status: 'running' },
    'share-ledger.json': { version: 1, days: {}, operations: [] },
    'video-summary-index.json': { version: 1, works: {} },
    'chat-inbound-shares.json': { version: 1, items: [] },
    ...over,
  };
  for (const [name, value] of Object.entries(state)) { if (value === undefined) continue; if (typeof value === 'string') fs.writeFileSync(path.join(dir, name), value); else writeJson(dir, name, value); }
  fs.writeFileSync(path.join(dir, 'chat-events.jsonl'), (over.events || []).map(e => JSON.stringify(e)).join('\n') + (over.events?.length ? '\n' : ''));
  const control = path.join(dir, '..', 'control'); fs.mkdirSync(control, { recursive: true }); fs.writeFileSync(path.join(control, 'browser.json'), JSON.stringify({ pid: 5151, port: 9227, ready: true }));
  return dir;
}
const snap = (dir, n = now) => collectSnapshot({ stateDir: dir, now: n, dayStartHour: 4 });

test('D1 04:00 日界：03:59 仍算前一天，04:00 起算新一天；审计截止为当天 22:00', () => {
  assert.equal(dayKey(Date.parse('2026-12-25T03:59:59+08:00'), 4), '2026-12-24');
  assert.equal(dayKey(Date.parse('2026-12-25T04:00:00+08:00'), 4), '2026-12-25');
  assert.equal(dayKey(Date.parse('2026-12-25T19:00:00+08:00'), 4), '2026-12-25');
  assert.equal(dayStartMs(Date.parse('2026-12-25T19:00:00+08:00'), 4), Date.parse('2026-12-25T04:00:00+08:00'));
  assert.equal(auditDeadlineMs(Date.parse('2026-12-25T19:00:00+08:00'), { dayStartHour: 4, auditHour: 22 }), Date.parse('2026-12-25T22:00:00+08:00'));
  assert.ok(Number.isNaN(parseTime('56分钟前')) && Number.isNaN(parseTime('16:42')));
  assert.equal(parseTime('2026-12-25T10:00:00.000Z'), Date.parse('2026-12-25T10:00:00Z'));
});

test('D2 覆盖提前预警：剩 4 人、20 分钟间隔、距 22:00 只剩 60 分钟 → critical 并给出降低 minGapMinutes 的建议', () => {
  const at = Date.parse('2026-12-25T21:00:00+08:00');
  const dir = baseState({ 'greet-coverage.json': { day: '2026-12-25', updatedAt: new Date(at).toISOString(), total: 6, contacted: 2, greeted: [{ name: '好友A' }], replied: [{ name: '好友B' }], missed: [{ name: '好友C', code: 'idle', reason: '未到静置', retryable: true }, { name: '好友D', code: 'idle', retryable: true }, { name: '好友E', code: 'idle', retryable: true }, { name: '好友F', code: 'idle', retryable: true }], summary: '今日 6 位好友：问候 1、回复 1、未联系 4。' } });
  const res = checkCoverage(snap(dir, at));
  assert.equal(res.status, 'critical');
  assert.match(res.evidence.join('\n'), /预计赶不上 22:00 全覆盖/);
  assert.ok(res.suggestions.some(s => /minGapMinutes/.test(s)));
});

test('D3 覆盖完成：6/6 无未联系 → ok；服务刚重启导致覆盖缺失会体现在 evidence', () => {
  const at = Date.parse('2026-12-25T21:40:00+08:00');
  const dir = baseState({ 'greet-coverage.json': { day: '2026-12-25', updatedAt: new Date(at).toISOString(), total: 6, contacted: 6, greeted: [{ name: 'A' }], replied: [{ name: 'B' }], missed: [], summary: '今日 6 位好友：问候 5、回复 1、未联系 0。' } });
  const res = checkCoverage(snap(dir, at));
  assert.equal(res.status, 'ok');
  assert.match(res.summary, /未联系 0/);
  const justAfter = checkCoverage(snap(dir, Date.parse('2026-12-25T22:03:00+08:00')));
  assert.equal(justAfter.status, 'ok', '刚过 22:00 的 5 分钟内还没看到 audit 不告警');
  const late = checkCoverage(snap(dir, Date.parse('2026-12-25T22:10:00+08:00')));
  assert.equal(late.status, 'warn', '审计时间超 5 分钟仍无 greet-audit.json 时只 warn（不是 critical），因为 coverage 已 6/6');
});

test('D4 服务健康：心跳新鲜为 ok；心跳超过 180s 或锁状态非 running 或 pid 不存在为 critical', () => {
  const dir = baseState();
  const ok = checkService(snap(dir), { now, isPidAlive: () => true });
  assert.equal(ok.status, 'ok');
  const stale = checkService(snap(dir), { now: now + 200_000, isPidAlive: () => true });
  assert.equal(stale.status, 'critical');
  assert.match(stale.evidence.join('\n'), /心跳超过 180s/);
  const dead = checkService(snap(dir), { now, isPidAlive: () => false });
  assert.equal(dead.status, 'critical');
  const noLock = baseState({ 'chat-loop.lock': undefined });
  assert.equal(checkService(snap(noLock), { now, isPidAlive: () => true }).status, 'critical');
});

test('D5 交付不确定/暂停为 warn；15 分钟内的服务暂缓（BROWSER_NOT_RUNNING）为 critical', () => {
  const ev = [
    { at: new Date(now - 20 * MIN).toISOString(), type: 'delivery.uncertain', recipientId: 'conv:11111111', message: '未取得回读' },
    { at: new Date(now - 15 * MIN).toISOString(), type: 'contact.paused', recipientId: 'conv:22222222', reason: '快照不稳定' },
  ];
  const dir = baseState({ events: ev });
  const res = checkOutbound(snap(dir), { now });
  assert.equal(res.status, 'warn');
  assert.match(res.evidence.join('\n'), /delivery\.uncertain 1 条/);
  assert.match(res.evidence.join('\n'), /contact\.paused 1 次/);
  const dir2 = baseState({ events: [...ev, { at: new Date(now - 3 * MIN).toISOString(), type: 'service.deferred', code: 'BROWSER_NOT_RUNNING' }] });
  assert.equal(checkOutbound(snap(dir2), { now }).status, 'critical');
  // 服务随后已恢复（service.started 在暂缓之后）：旧的暂缓解除，不再报 critical
  const dir3 = baseState({ events: [...ev, { at: new Date(now - 3 * MIN).toISOString(), type: 'service.deferred', code: 'BROWSER_NOT_RUNNING' }, { at: new Date(now - 1 * MIN).toISOString(), type: 'service.started' }] });
  assert.equal(checkOutbound(snap(dir3), { now }).status, 'warn');
});

function mediaState(over = {}) {
  const line = (id, text, extra = {}) => ({ id: 'msg:' + id, sender: 'outgoing', text, sentAt: new Date(now - 10 * MIN).toISOString(), ...extra });
  const contacts = {
    'conv:11111111': { status: 'ready', context: [
      { id: 'msg:in1', sender: 'incoming', text: '这什么视频啊', sentAt: new Date(now - 12 * MIN).toISOString() },
      line('visual1', '我看到画面里有一件蓝色外套，挺好看的'),
      line('unknown1', '我这边没收到小鱼图的画面诶，附件显示是未识别的，真看不到'),
      line('self1', '今天有点想画只像素小鱼，结果手一抖画歪了'),
      line('dup1', '今天的晚霞很好看呀'),
      line('dup2', '今天的晚霞很好看呀'),
      { id: 'msg:old', sender: 'outgoing', text: '这条视频讲了什么故事', sentAt: '56分钟前' },
    ] },
  };
  return baseState({ 'chat-policy.json': allow(['用户007']), 'chat-watermarks.json': { version: 1, contacts }, ...over });
}

test('D6 幻觉/误读规则：视觉断言无深读证据、未识别附件误读、自我行为断言、重复回复都要标出', () => {
  const dir = mediaState();
  const res = checkMediaEvidence(snap(dir), { now });
  assert.equal(res.status, 'warn');
  const codes = res.findings.map(f => f.code);
  assert.ok(codes.includes('VISUAL_CLAIM_WITHOUT_EVIDENCE'), codes.join(','));
  assert.ok(codes.includes('UNKNOWN_ATTACHMENT_MISREAD'));
  assert.ok(codes.includes('SELF_ACTION_CLAIM'));
  assert.ok(codes.includes('REPEATED_OUTGOING'));
  assert.ok(!res.findings.some(f => f.messageId === 'msg:old'), '相对时间（56分钟前）不判定，不误报');
});

test('D7 有 reply.media_observed 的深读证据（frameCount>=2 且非 card-metadata-only）时，视觉断言不再告警', () => {
  const ev = [{ at: new Date(now - 9 * MIN).toISOString(), type: 'reply.media_observed', replyMessageId: 'msg:visual1', items: [{ messageId: 'msg:x', mediaType: 'shared-work', videoId: '777', frameCount: 4, scope: 'video-frames' }] }];
  const dir = mediaState({ events: ev });
  const res = checkMediaEvidence(snap(dir), { now });
  assert.ok(!res.findings.some(f => f.code === 'VISUAL_CLAIM_WITHOUT_EVIDENCE' && f.messageId === 'msg:visual1'));
  assert.doesNotMatch(JSON.stringify(res.findings), /no-match/);
});

test('D8 分享前是否读过：近期成功分享既无摘要也无理由 → 告警；有理由原话或摘要索引 → 不告警', () => {
  const op = { operationId: 'op1', videoId: '777', recipientId: 'conv:11111111', reason: '', status: 'resolved-confirmed', day: '2026-12-25', startedAt: new Date(now - 30 * MIN).toISOString(), completedAt: new Date(now - 29 * MIN).toISOString() };
  const bad = checkMediaEvidence(snap(mediaState({ 'share-ledger.json': { version: 1, days: {}, operations: [op] } })), { now });
  assert.ok(bad.findings.some(f => f.code === 'SHARE_WITHOUT_READ_EVIDENCE'));
  const good1 = checkMediaEvidence(snap(mediaState({ 'share-ledger.json': { version: 1, days: {}, operations: [{ ...op, reason: '这条小鱼画得很有趣，想给好友看看' }] } })), { now });
  assert.ok(!good1.findings.some(f => f.code === 'SHARE_WITHOUT_READ_EVIDENCE'));
  const good2 = checkMediaEvidence(snap(mediaState({ 'share-ledger.json': { version: 1, days: {}, operations: [op] }, 'video-summary-index.json': { version: 1, works: { 777: { summary: '画面里有一只蓝色小鱼', at: new Date(now - 40 * MIN).toISOString() } } } })), { now });
  assert.ok(!good2.findings.some(f => f.code === 'SHARE_WITHOUT_READ_EVIDENCE'));
});

test('D9 好友分享的作品：24h 内无深读证据 → INBOUND_SHARE_NOT_WATCHED；摘要索引可证明已读；not-sent 账本不算成功分享', () => {
  const share = { recipientId: 'conv:11111111', videoId: '888', messageId: 'msg:in1', at: new Date(now - 2 * 60 * MIN).toISOString() };
  const dir = mediaState({ 'chat-inbound-shares.json': { version: 1, items: [share] } });
  const res = checkMediaEvidence(snap(dir), { now });
  assert.ok(res.findings.some(f => f.code === 'INBOUND_SHARE_NOT_WATCHED' && f.videoId === '888'));
  const readDir = mediaState({ 'chat-inbound-shares.json': { version: 1, items: [share] }, 'video-summary-index.json': { version: 1, works: { 888: { summary: '一个女孩在跳舞', at: new Date(now - 100 * MIN).toISOString() } } } });
  assert.ok(!checkMediaEvidence(snap(readDir), { now }).findings.some(f => f.code === 'INBOUND_SHARE_NOT_WATCHED'));
  const failed = { operationId: 'op2', videoId: '999', recipientId: 'conv:11111111', reason: '', status: 'not-sent', day: '2026-12-25', startedAt: new Date(now - 20 * MIN).toISOString() };
  assert.ok(!checkMediaEvidence(snap(mediaState({ 'share-ledger.json': { version: 1, days: {}, operations: [failed] } })), { now }).findings.some(f => f.code === 'SHARE_WITHOUT_READ_EVIDENCE'));
});

test('D10 报告产物：Markdown/HTML/JSON/findings 写入 watchdog 目录，HTML 正确转义，review 追加 records 并标注 findings', async () => {
  const dir = mediaState();
  const { report, files } = runWatchdog({ stateDir: dir, now, write: true, isPidAlive: () => true });
  assert.equal(report.version, '1');
  assert.equal(report.day, '2026-12-25');
  assert.equal(report.counts.ok + report.counts.warn + report.counts.critical, 4);
  assert.ok(fs.existsSync(files.md) && fs.existsSync(files.html) && fs.existsSync(files.latestJson) && fs.existsSync(files.findingsFile));
  const md = fs.readFileSync(files.md, 'utf8');
  assert.match(md, /大肥鱼会话质量看门狗日报 · 2026-12-25/);
  assert.match(md, /今日待人工复核清单/);
  assert.match(renderHtml(report), /<html lang="zh-CN">/);
  assert.equal(escapeHtml('<script>alert("x")</script>'), '&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;');
  const cliOut = [];
  const code = await runCli(['run', '--state-dir', dir, '--json', '--no-write'], { stdout: (line) => cliOut.push(line) });
  assert.ok([0, 1, 2].includes(code));
  const parsed = JSON.parse(cliOut.join(''));
  // CLI 的 run 走真实时钟（不接受 now 夹具），日报日期取当前上海日期；不能写死 12-25 否则跨天即红。
  const todayShanghai = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  assert.equal(parsed.report.day, todayShanghai);
  const findings = JSON.parse(fs.readFileSync(files.findingsFile, 'utf8'));
  const first = findings.findings.find(f => f.code === 'SELF_ACTION_CLAIM');
  assert.ok(first?.id);
  const record = recordReview({ stateDir: dir, day: '2026-12-25', code: 'SELF_ACTION_CLAIM', messageId: first.messageId, verdict: 'confirmed', note: '确认编造', now });
  assert.equal(record.verdict, 'confirmed');
  const reviews = fs.readFileSync(path.join(watchdogDir(dir), 'reviews.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(reviews.length, 1);
  const after = JSON.parse(fs.readFileSync(files.findingsFile, 'utf8'));
  assert.equal(after.findings.find(f => f.id === first.id).review.verdict, 'confirmed');
  assert.throws(() => recordReview({ stateDir: dir, day: '2026-12-25', code: 'SELF_ACTION_CLAIM', verdict: 'whatever' }), /verdict/);
});

test('D11 定时器：tick 立即执行并产出报告，stop 后不再运行；logger 收到 watchdog.report', () => {
  const dir = baseState({ 'greet-coverage.json': { day: '2026-12-25', updatedAt: new Date(now).toISOString(), total: 6, contacted: 6, greeted: [{ name: 'A' }], replied: [{ name: 'B' }], missed: [], summary: '今日 6 位好友：问候 5、回复 1、未联系 0。' } });
  const logs = [];
  const handle = startWatchdog({ stateDir: dir, now: () => now, isPidAlive: () => true, intervalMs: 600_000, initialDelayMs: 0, logger: (event, payload) => logs.push({ event, payload }) });
  try { const res = handle.tick(); assert.equal(res.report.day, '2026-12-25'); assert.ok(fs.existsSync(path.join(watchdogDir(dir), 'watchdog-2026-12-25.html'))); } finally { handle.stop(); }
  assert.ok(logs.some(l => l.event === 'watchdog.report'));
  assert.equal(handle.tick(), null, 'stop 后 tick 不再产出');
});
