// ============================================================
// 相对窗口身份自愈（2026-12-30）
//
// 现场：皖江哈士奇 conv:2885af47 从 22:22 起每条新消息都被判成 ambiguous-new → 暂停，
// 只能等十分钟一次的补答；22:31 大肥鱼发出的回复因拿不到 new-tail 回读还被记成交付不确定。
//
// 两个根因：
//   1) 可信锚点（latestWindows）滑出页面只渲染的一小段窗口后，trustedOverlap 永远是 null；
//      旧逻辑只认它续锚，上一轮明明已核实最新端、和当前窗口有重叠（previousOverlap）也不用，
//      于是新尾巴永远拿不到资格，锚点也永远不前进 —— 一次断链就永久锁死。
//   2) 表情/图片的严格指纹不含图片地址，两个不同表情 signature 相同；重叠判定要求后缀
//      在窗口里只出现一次，重复表情一出现就把重叠打断。
//
// 另：没取得资格的新消息原先在抛错前就先写进 seen 水位，下一轮不会再进 discovered，
// 就算身份恢复也只能等补答；现在由 qualifiedDiscoveredIds 拦下，留给下一轮重判。
// ============================================================
import test from 'node:test';
import assert from 'node:assert/strict';
import { MessageIdentityTracker } from '../message-tracker.mjs';
import { qualifiedDiscoveredIds } from '../chat-service.mjs';

const row = (order, sender, text, extra = {}) => ({
  nativeId: null, order, orderMode: 'relative', sender, direction: sender,
  kind: 'text', text, latestEndVerified: true, ...extra,
});

const sortie = identified => identified.map(row => row.arrivalClassification);

test('W1 锚点滑出可视窗口后，上一轮已核实窗口的重叠仍能判新尾巴并推进锚点', () => {
  const tracker = new MessageIdentityTracker();
  const w1 = [row(0, 'incoming', 'A'), row(1, 'outgoing', 'B'), row(2, 'incoming', 'C')];
  assert.deepEqual(sortie(tracker.identify('c-chain', w1)), ['baseline', 'baseline', 'baseline']);

  // 窗口跳到了锚点完全看不见的新片段：首轮只能保守判待定，不能误回
  const jump = [row(0, 'incoming', 'D'), row(1, 'outgoing', 'E')];
  const jumpOut = tracker.identify('c-chain', jump);
  assert.deepEqual(sortie(jumpOut), ['ambiguous-new', 'ambiguous-new']);

  // 紧接着对方又发来一条：上一轮窗口（已核实最新端）与当前重叠，新消息应立刻获得回复资格
  const next = [...jump, row(2, 'incoming', 'F')];
  const out = tracker.identify('c-chain', next);
  assert.deepEqual(sortie(out), ['known-old-window', 'known-old-window', 'new-tail']);
  assert.equal(out[2].eligibleForReply, true, '新消息必须能直接回复，不再等补答');
  assert.deepEqual(out.slice(0, 2).map(item => item.id), jumpOut.map(item => item.id), 'D/E 的旧身份沿链保留');

  // 锚点已推进：再下一条也按正常 trustedOverlap 判 new-tail
  const later = [...next, row(3, 'incoming', 'G')];
  assert.equal(sortie(tracker.identify('c-chain', later)).at(-1), 'new-tail');
});

test('W2 上一轮没核实最新端时，不用它的重叠续链（防误判）', () => {
  const tracker = new MessageIdentityTracker();
  const w1 = [row(0, 'incoming', 'A'), row(1, 'incoming', 'B'), row(2, 'incoming', 'C')];
  tracker.identify('c-unverified', w1);

  // 这一轮页面没确认滚到最新端
  const unverified = [0, 1, 2].map(index => row(index, 'incoming', ['B', 'C', 'D'][index], { latestEndVerified: false }));
  assert.deepEqual(sortie(tracker.identify('c-unverified', unverified)), ['known-old-window', 'known-old-window', 'ambiguous-new']);

  // 下一轮只与上一轮未核实窗口重叠，锚点与它不重叠：不能凭这一轮的重叠给新消息资格
  const next = [row(0, 'incoming', 'D'), row(1, 'incoming', 'E')];
  const out = tracker.identify('c-unverified', next);
  assert.equal(out[0].arrivalClassification, 'known-old-window');
  assert.equal(out[1].arrivalClassification, 'ambiguous-new');
  assert.equal(out[1].eligibleForReply, false);
});

test('W3 两个不同表情指纹相同（图片地址不同），重叠判定不会把它们混成同一条', () => {
  const tracker = new MessageIdentityTracker();
  const emoji = (order, src) => ({
    nativeId: null, order, orderMode: 'relative', sender: 'outgoing', direction: 'outgoing',
    kind: 'emoji', text: '', media: { type: 'emoji', label: null, images: [{ src }] }, latestEndVerified: true,
  });
  const first = tracker.identify('c-emoji', [emoji(0, 'https://p3-sign.douyinpic.com/obj/ies.fe.effect/aaa')]);

  const out = tracker.identify('c-emoji', [
    emoji(0, 'https://p3-sign.douyinpic.com/obj/ies.fe.effect/aaa'),
    emoji(1, 'https://p5-ex-gddgtc-sign.douyinpic.com/obj/ies.fe.effect/bbb'),
  ]);
  assert.deepEqual(sortie(out), ['known-old-window', 'new-tail']);
  assert.equal(out[0].id, first[0].id, '同一个表情换 CDN 域名后路径一致，仍是同一条');
  assert.notEqual(out[1].id, first[0].id, '另一个表情不能被当成同一条旧消息');
});

test('W4 待核资格的新消息不写进 seen 水位，下一轮还能重判', () => {
  const discovered = [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }, { id: 'e' }];
  const fresh = [
    { id: 'a', sender: 'incoming', eligibleForReply: true },
    { id: 'b', sender: 'incoming', eligibleForReply: false },
    { id: 'c', sender: 'incoming', eligibleForReply: false },
    { id: 'd', sender: 'outgoing', eligibleForReply: false },
    { id: 'e', sender: 'incoming', eligibleForReply: false },
  ];
  const committed = qualifiedDiscoveredIds(discovered, fresh, new Set(['c']), new Set(['e']));
  assert.deepEqual(committed, ['a', 'c', 'd', 'e'], '没有资格、也不在恢复/已核名单里的 b 要留给下一轮');
  assert.equal(committed.includes('b'), false);
});

test('W5 新到的图片加载完成、补上原生 ID 后，仍沿用加载前的消息 ID', () => {
  // 2027-01-02 19:06 皖江哈士奇会话：图片刚到还没解码完，先拿到相对窗口 ID；
  // 约 2 秒后加载完成，DOM 补上原生 ID，旧逻辑把同一条图判成另一条 → 暂停 + 补答时漏图。
  const tracker = new MessageIdentityTracker();
  const base = [row(0, 'outgoing', 'a', { nativeId: 'n0' }), row(1, 'incoming', 'b', { nativeId: 'n1' })];
  tracker.identify('c-image', base);
  const pending = row(2, 'incoming', '', {
    nativeId: null, kind: 'image', media: { type: 'image', images: [], resources: [], imageMd5: undefined },
  });
  const first = tracker.identify('c-image', [...base, pending]);
  assert.equal(first.at(-1).arrivalClassification, 'new-tail');
  const loaded = row(2, 'incoming', '', {
    nativeId: 'img-302f', kind: 'image',
    media: { type: 'image', imageMd5: 'md5-302f', images: [{ src: 'data:image/png;base64,AAAA' }], resources: [{ resourceRef: 'media:x', label: null }] },
  });
  const second = tracker.identify('c-image', [...base, loaded]);
  assert.equal(second.at(-1).id, first.at(-1).id, '同一条图片消息不能在加载完成后换号');
});

test('W6 旧图已有原生 ID、新图还在加载时，不能把新图认成旧图', () => {
  const tracker = new MessageIdentityTracker();
  const base = [row(0, 'outgoing', 'a', { nativeId: 'n0' })];
  const oldImage = row(1, 'incoming', '', {
    nativeId: 'old-img', kind: 'image',
    media: { type: 'image', imageMd5: 'old', images: [{ src: 'https://p3-sign.douyinpic.com/obj/old.webp' }], resources: [{ resourceRef: 'media:old', label: null }] },
  });
  tracker.identify('c-reverse', [...base, oldImage]);
  const fresh = row(2, 'incoming', '', { nativeId: null, kind: 'image', media: { type: 'image', images: [], resources: [] } });
  const out = tracker.identify('c-reverse', [...base, oldImage, fresh]);
  assert.equal(out.at(-1).arrivalClassification, 'new-tail');
  assert.notEqual(out.at(-1).id, out.at(-2).id, '新图片必须拿新 ID，不能被当成旧图跳过回复');
});
