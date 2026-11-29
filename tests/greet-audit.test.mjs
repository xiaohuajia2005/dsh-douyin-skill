import test from 'node:test';
import assert from 'node:assert/strict';
import {
  greetAuditDue, buildGreetAudit, describeGreetAudit, localHour, GREET_AUDIT_HOUR,
} from '../service/greet-audit.mjs';

// 北京时间 2026-11-26 22:00（= UTC 14:00）。审计点固定在这里，避免测试随时区漂移。
const NOW = Date.parse('2026-11-26T22:00:00+08:00');
const hoursAgo = value => new Date(NOW - value * 3_600_000).toISOString();
const DAY = '2026-11-26';

const contact = (id, name, extra = {}) => ({ id, name, identityVerified: true, ...extra });
const incoming = (text, offsetHours) => ({ id: `m-${text}`, sender: 'incoming', text, sentAt: hoursAgo(offsetHours) });
const outgoing = (text, offsetHours) => ({ id: `m-${text}`, sender: 'outgoing', text, sentAt: hoursAgo(offsetHours) });

const auditOf = ({ allowlist, watermarks = {}, proactiveState = {}, ...rest }) => buildGreetAudit({
  now: NOW, day: DAY, allowlist, watermarks, proactiveState, minIdleHours: 2, catchUpMaxAgeHours: 12, ...rest,
});

// ---- 触发时机 ----
test('A1 22 点前不审，22 点整审，当天审过就不再审', () => {
  assert.equal(GREET_AUDIT_HOUR, 22);
  assert.equal(greetAuditDue({ now: NOW, hour: 21 }).due, false);
  assert.equal(greetAuditDue({ now: NOW, hour: 22 }).due, true);
  assert.equal(greetAuditDue({ now: NOW, hour: 23 }).due, true, '过了静默起点仍要结算，第二天早上能看到');
  assert.equal(greetAuditDue({ now: NOW, hour: 22, record: { day: DAY } }).due, false);
  assert.equal(greetAuditDue({ now: NOW, hour: 22, record: { day: '2026-11-25' } }).due, true, '昨天的记录不算今天');
});

test('A2 拿不到时间时不审，也不抛错', () => {
  assert.equal(greetAuditDue({ now: NaN }).due, false);
  assert.equal(localHour(NaN), null);
});

test('A3 小时数按北京时间算，不受 UTC 偏移影响', () => {
  assert.equal(localHour(Date.parse('2026-11-26T22:00:00+08:00')), 22);
  assert.equal(localHour(Date.parse('2026-11-26T00:30:00+08:00')), 0);
});

// ---- 逐位判定 ----
test('A4 主动问候账本里今天有记录 = 已问候', () => {
  const audit = auditOf({
    allowlist: [contact('c1', '谢太傅')],
    proactiveState: { contacts: { c1: { day: DAY, count: 1, lastSentAt: hoursAgo(1) } } },
  });
  assert.equal(audit.greeted.length, 1);
  assert.equal(audit.missed.length, 0);
  assert.equal(audit.summary, '今日 1 位好友：问候 1、回复 0、未联系 0。');
});

test('A5 今天有出站消息但没主动问候 = 已回复（也算联系上了）', () => {
  const audit = auditOf({
    allowlist: [contact('c1', '阿瓦达啃大瓜')],
    watermarks: { contacts: { c1: { context: [incoming('在吗', 3), outgoing('在的', 2.5)] } } },
  });
  assert.equal(audit.replied.length, 1);
  assert.equal(audit.greeted.length, 0);
  assert.equal(audit.missed.length, 0);
});

test('A6 对方在补答窗口内发来、今天没补上 = await-catchup，可补救', () => {
  const audit = auditOf({
    allowlist: [contact('c1', '皖江哈士奇')],
    watermarks: { contacts: { c1: { context: [outgoing('我说的', 6), incoming('对方说的', 3)] } } },
  });
  assert.equal(audit.missed.length, 1, '今天发过消息但留了没回的尾巴，不能算已联系');
  assert.equal(audit.missed[0].code, 'await-catchup');
  assert.equal(audit.missed[0].idleHours, 3);
  assert.deepEqual(audit.retryable, ['c1']);
});

// 四文鱼的真实形态：11-24 04:50 发来三条，补答两次都没发出去，之后问候天天让路。
test('A7 对方超补答窗口还没回 = stale-incoming，必须算作"本可开口却没发"', () => {
  const audit = auditOf({
    allowlist: [contact('c1', '四文鱼')],
    watermarks: {
      contacts: {
        c1: {
          status: 'ready',
          context: [outgoing('低碳水这仨字听着就不好吃', 66), incoming('你可以多嚼一嚼token', 65), incoming('吃到嘴里的算自己的', 65)],
        },
      },
    },
    proactiveState: { contacts: { c1: { day: '2026-11-24', count: 1 } } },
  });
  assert.equal(audit.missed.length, 1);
  assert.equal(audit.missed[0].code, 'stale-incoming');
  assert.equal(Math.round(audit.missed[0].idleHours), 65);
  assert.match(audit.missed[0].reason, /超补答窗口/);
  assert.equal(audit.missed[0].preview, '吃到嘴里的算自己的');
  assert.deepEqual(audit.retryable, ['c1']);
});

test('A8 最后一条是本人、今天还没问候 = not-yet，可补救', () => {
  const audit = auditOf({
    allowlist: [contact('c1', '谢太傅')],
    watermarks: { contacts: { c1: { context: [outgoing('昨天说的', 30)] } } },
  });
  assert.equal(audit.missed[0].code, 'not-yet');
  assert.match(audit.missed[0].reason, /今天还没问候/);
  assert.deepEqual(audit.retryable, ['c1']);
});

test('A9 会话被暂停、身份待核、有待发内容时，不列为可补救', () => {
  const allowlist = [contact('c1', '暂停'), contact('c2', '待核'), contact('c3', '待发')];
  const audit = auditOf({
    allowlist,
    watermarks: {
      contacts: {
        // 都是昨天之后就再没出过消息，今天确实没联系上
        c1: { status: 'paused', reason: '发送前检查未通过。', context: [outgoing('x', 30)] },
        c2: { status: 'ready', identityReviewRequired: true, context: [outgoing('x', 30)] },
        c3: { status: 'ready', pending: { phase: 'outbound-wait' }, context: [outgoing('x', 30)] },
      },
    },
  });
  assert.deepEqual(audit.missed.map(item => item.code), ['paused', 'identity', 'pending-outbound']);
  assert.deepEqual(audit.retryable, [], '这些都不是"忘了问候"，补发会出事');
  assert.match(audit.missed[0].reason, /发送前检查未通过/);
});

test('A9b 今天已经联系过的会话，即使随后被暂停，也不报"没问候到"', () => {
  const audit = auditOf({
    allowlist: [contact('c1', '暂停')],
    watermarks: { contacts: { c1: { status: 'paused', context: [outgoing('今天回过', 3)] } } },
  });
  assert.equal(audit.replied.length, 1);
  assert.equal(audit.missed.length, 0);
});

test('A10 未核对身份、无消息、方向不明的会话都算未联系，但各给各的理由', () => {
  const audit = auditOf({
    allowlist: [contact('c1', '未核对', { identityVerified: false }), contact('c2', '空会话'), contact('c3', '方向不明')],
    watermarks: { contacts: { c3: { context: [{ id: 'm', sender: 'unknown', text: '??', sentAt: hoursAgo(3) }] } } },
  });
  assert.deepEqual(audit.missed.map(item => item.code), ['unverified', 'no-messages', 'direction']);
  assert.deepEqual(audit.retryable, []);
});

test('A11 空名单不抛错，且明确说"0 位"而不是假装通过', () => {
  const audit = auditOf({ allowlist: [] });
  assert.equal(audit.total, 0);
  assert.equal(audit.summary, '今日 0 位好友：问候 0、回复 0、未联系 0。');
  assert.match(describeGreetAudit(audit), /每位好友今天都联系上了/);
});

test('A12 名单里的脏数据被跳过，不影响其余人', () => {
  const audit = auditOf({
    allowlist: [null, undefined, {}, { id: '' }, { id: 42 }, contact('c1', '正常')],
    watermarks: { contacts: { c1: { context: [outgoing('x', 30)] } } },
  });
  assert.equal(audit.total, 1);
  assert.equal(audit.missed.length, 1);
});

test('A13 白天就有出站但只在昨天的，不算今天已联系', () => {
  const audit = auditOf({
    allowlist: [contact('c1', '谢太傅')],
    watermarks: { contacts: { c1: { context: [outgoing('昨天 21:53 说的', 25)] } } },
  });
  assert.equal(audit.replied.length, 0, '昨天的出站不能抵今天的问候');
  assert.equal(audit.missed[0].code, 'not-yet');
});

test('A14 汇总文案能直接贴到面板：没联系上的写名字和代码', () => {
  const audit = auditOf({
    allowlist: [contact('c1', '四文鱼'), contact('c2', '谢太傅')],
    watermarks: { contacts: { c1: { context: [incoming('吃到嘴里的算自己的', 65)] }, c2: { context: [outgoing('x', 30)] } } },
  });
  const text = describeGreetAudit(audit);
  assert.match(text, /^2026-11-26 /);
  assert.match(text, /未联系 2/);
  assert.match(text, /四文鱼（stale-incoming）/);
  assert.match(text, /谢太傅（not-yet）/);
});

test('A15 已过静默起点时在文案里标出来，别让人以为还能补', () => {
  const audit = auditOf({
    allowlist: [contact('c1', '四文鱼')],
    watermarks: { contacts: { c1: { context: [outgoing('x', 30)] } } },
    hour: 23,
    quiet: true,
  });
  assert.equal(audit.quiet, true);
  assert.match(describeGreetAudit(audit), /已过静默起点/);
});
