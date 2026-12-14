// ============================================================
// 迟到新消息的救回（2026-12-14）
//
// 现场：皖江哈士奇 conv:2885af47，本地 21:31:23（13:31:23Z）对方发「你好。」，
// 21:34 被判成加载出来的历史行只记水位，21:36:31 才靠十分钟一次的补答捞回来。
// 这个会话当天四次新消息全走这条路，用户看到的就是"会话卡住不回"。
//
// 锚点是自己最后一次开口的时间，不是上次读完的时间：误判那次读取会把水位推到
// 消息后面，用 lastCheckedAt 当锚点就永远救不回来（A10 就是钉这个）。
// ============================================================
import test from 'node:test';
import assert from 'node:assert/strict';
import { splitLateArrivals, isLateArrival, lastOutgoingAt, OLD_ARRIVAL_KINDS } from '../chat/late-arrival.mjs';

const NOW = Date.parse('2026-12-14T13:34:21.000Z');       // 本地 21:34:21，出事那次读取
const SPOKE_AT = Date.parse('2026-12-14T12:37:31.000Z');   // 本地 20:37:31，我上次发回复
const CHECKED_AT = '2026-12-14T13:33:33.000Z';             // 上一次读完（已把水位推过去）

// 现场那条消息的形状（字段取自 state/chat-watermarks.json 的实际记录）。
const incoming = (id, createdAt, extra = {}) => ({
  id,
  sender: 'incoming',
  text: '你好。',
  arrivalClassification: 'known-old-window',
  identitySource: 'dom-message-id',
  nativeCreatedAt: createdAt,
  latestEndVerified: false,
  order: 12,
  ...extra,
});

const run = (messages, extra = {}) => splitLateArrivals({ messages, since: SPOKE_AT, lastCheckedAt: CHECKED_AT, now: NOW, ...extra });

test('A1 时间晚于上次开口：按新尾巴救回，可以直接回复', () => {
  const { old, recovered } = run([incoming('msg:new', '2026-12-14T13:31:23.735Z')]);
  assert.equal(old.length, 0, '不该再当成历史行');
  assert.equal(recovered.length, 1);
  assert.equal(recovered[0].id, 'msg:new');
  assert.equal(recovered[0].arrivalClassification, 'new-tail', '要改判成新尾巴');
  assert.equal(recovered[0].eligibleForReply, true, '不然会走到未资格暂停');
  assert.equal(recovered[0].recoveredFrom, 'late-arrival-timestamp');
  assert.equal(recovered[0].text, '你好。', '正文要原样带着');
});

test('A2 时间早于上次开口：维持历史判定，只记水位', () => {
  const { old, recovered } = run([incoming('msg:old', '2026-12-02T14:59:32.004Z')]);
  assert.equal(recovered.length, 0);
  assert.deepEqual(old.map(item => item.id), ['msg:old']);
});

test('A3 同一秒也不算新：严格晚于才救，避免边界反复', () => {
  const same = new Date(SPOKE_AT).toISOString();
  const { old, recovered } = run([incoming('msg:same', same)]);
  assert.equal(recovered.length, 0);
  assert.equal(old.length, 1);
});

test('A4 自己发出的回显不救（会变成自问自答）', () => {
  const { old, recovered } = run([incoming('msg:mine', '2026-12-14T13:31:23.735Z', { sender: 'outgoing' })]);
  assert.equal(recovered.length, 0);
  assert.equal(old.length, 1);
});

test('A5 没有原生消息 ID、时间来自内容指纹的不救', () => {
  const byContent = { ...incoming('msg:fp', '2026-12-14T13:31:23.735Z'), identitySource: 'dom-order-content-fingerprint' };
  const { old, recovered } = run([byContent]);
  assert.equal(recovered.length, 0);
  assert.equal(old.length, 1);
});

test('A6 没有可信时间戳的不救，缺时间戳就当历史', () => {
  const noTime = { ...incoming('msg:notime', ''), nativeCreatedAt: undefined, sentAt: undefined };
  const { old, recovered } = run([noTime]);
  assert.equal(recovered.length, 0);
  assert.equal(old.length, 1);
});

test('A7 没有任何锚点（首次读取）时不救，宁可等下一轮', () => {
  const { old, recovered } = splitLateArrivals({ messages: [incoming('msg:new', '2026-12-14T13:31:23.735Z')], lastCheckedAt: null, now: NOW });
  assert.equal(recovered.length, 0);
  assert.equal(old.length, 1);
});

test('A8 已在资格名单里的不算历史也不算迟到，交给原流程', () => {
  const { old, recovered } = run([incoming('msg:qualified', '2026-12-14T13:31:23.735Z')], { qualifiedIds: new Set(['msg:qualified']) });
  assert.equal(old.length, 0);
  assert.equal(recovered.length, 0);
});

test('A9 已经是新尾巴/待定的消息不归这里管，原样略过', () => {
  const messages = [
    incoming('msg:tail', '2026-12-14T13:31:23.735Z', { arrivalClassification: 'new-tail' }),
    incoming('msg:amb', '2026-12-14T13:31:23.735Z', { arrivalClassification: 'ambiguous-new' }),
  ];
  const { old, recovered } = run(messages);
  assert.equal(old.length, 0, '新尾巴和待定的都不能被当成历史丢掉');
  assert.equal(recovered.length, 0);
});

test('A10 现场回放：21:31:23 的「你好。」在 21:34 那次读取里应当救回', () => {
  // 注意锚点：lastCheckedAt 已被 21:33:33 那次误判的读取推到消息后面，
  // 用它当锚点就救不回来——这条测的就是"必须用自己上次开口的时间"。
  const { recovered } = run([incoming('msg:90cde355df521ef70eb8d0375b2bc10441af0a2650ff8009196757f8894b644b', '2026-12-14T13:31:23.735Z')]);
  assert.equal(recovered.length, 1, '这条必须救回，不能等补答');
  assert.equal(recovered[0].arrivalClassification, 'new-tail');
  // 反证：同样的输入只给 lastCheckedAt，救不回来（这就是旧口径的漏洞）。
  const withCheckedOnly = splitLateArrivals({ messages: [incoming('msg:x', '2026-12-14T13:31:23.735Z')], lastCheckedAt: CHECKED_AT, now: NOW });
  assert.equal(withCheckedOnly.recovered.length, 0, '只靠读取时间当锚点是救不回的');
});

test('A11 三分类都覆盖：baseline / known-old-window / old-history 一视同仁', () => {
  for (const kind of OLD_ARRIVAL_KINDS) {
    const { recovered } = run([incoming(`msg:${kind}`, '2026-12-14T13:31:23.735Z', { arrivalClassification: kind })]);
    assert.equal(recovered.length, 1, `${kind} 里的新消息也要救`);
  }
});

test('A12 判定是纯函数：不改动传入的行', () => {
  const row = incoming('msg:pure', '2026-12-14T13:31:23.735Z');
  run([row]);
  assert.equal(row.arrivalClassification, 'known-old-window', '原对象不该被改写');
  assert.equal(row.eligibleForReply, undefined);
  assert.equal(isLateArrival(row, SPOKE_AT, { now: NOW }), true);
});

test('A13 超过一小时的迟到消息不救，交给补答或基线', () => {
  const { old, recovered } = run([incoming('msg:stale', '2026-12-14T11:30:00.000Z')]);
  assert.equal(recovered.length, 0, '一小时前的消息不当新一轮补');
  assert.equal(old.length, 1);
});

test('A14 锚点取自己最后一条消息，不被更早的上下文带偏', () => {
  const messages = [
    { id: 'o1', sender: 'outgoing', nativeCreatedAt: '2026-12-14T08:00:00.000Z' },
    { id: 'i1', sender: 'incoming', nativeCreatedAt: '2026-12-14T08:05:00.000Z' },
    { id: 'o2', sender: 'outgoing', nativeCreatedAt: '2026-12-14T12:37:31.000Z' },
  ];
  assert.equal(lastOutgoingAt(messages), SPOKE_AT);
  assert.equal(lastOutgoingAt([]), null, '没有自己说过话时返回 null，退回保守判定');
});

// ------------------------------------------------------------
// E 段：新候选的筛选也在函数里做（2026-12-14 轮询报 discovered is not defined）
//
// 现场：重启后每个会话的轮询都在调用点抛 ReferenceError 被暂停，面板一直是
// "尚未及时完成许可会话检查，暂不能确认在线"，好友会话全部收不到回复。
// 原因是调用点自己筛 `discovered` 的那行被弄丢了；现在筛选搬进函数，
// 调用点只解构返回值，E1~E3 钉住"水位里见过的绝不能再算新消息"。
// ------------------------------------------------------------

test('E1 水位里见过的消息不再算新候选，只有没见过的进 discovered', () => {
  const messages = [
    { id: 'msg:seen', sender: 'incoming', arrivalClassification: 'new-tail' },
    incoming('msg:new', '2026-12-14T13:31:23.735Z'),
  ];
  const { discovered, old, recovered } = run(messages, { seen: ['msg:seen'] });
  assert.deepEqual(discovered.map(item => item.id), ['msg:new'], '见过的那条不能重复处理');
  assert.equal(old.length, 0);
  assert.equal(recovered.length, 1);
});

test('E2 seen 传 Set 也认，空水位等价于全量候选', () => {
  const messages = [incoming('msg:a', '2026-12-14T13:31:23.735Z')];
  assert.deepEqual(run(messages, { seen: new Set(['msg:a']) }).discovered, []);
  assert.equal(run(messages, { seen: new Set() }).discovered.length, 1, '没有水位时全量都是候选');
  assert.equal(run(messages).discovered.length, 1, '不传 seen 时退回全量，老调用点行为不变');
});

test('E3 discovered 一定是数组：没有新消息时是空数组，调用点可以直接 .filter/.map', () => {
  const { discovered } = run([], { seen: ['whatever'] });
  assert.ok(Array.isArray(discovered), '返回值必须可迭代，否则调用点又会炸');
  assert.deepEqual(discovered, []);
});
