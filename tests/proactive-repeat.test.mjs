import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  normalizeForRepeat, recentOutgoingTexts, repeatedTexts,
  repeatSkipStep, repeatGaveUp, REPEAT_MIN_LENGTH, REPEAT_ATTEMPTS_PER_DAY,
} from '../service/proactive-repeat.mjs';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

test('P1 归一会抹掉空格、标点和表情，全半角视为同一句', () => {
  assert.equal(normalizeForRepeat('空气管饱，主打一个低碳水'), normalizeForRepeat('空气管饱 主打一个低碳水！'));
  assert.equal(normalizeForRepeat('好吃！！'), normalizeForRepeat('好吃'));
  assert.equal(normalizeForRepeat('哈啰🙂'), normalizeForRepeat('哈啰'));
  assert.equal(normalizeForRepeat('ＡＢＣ'), normalizeForRepeat('abc'));
  assert.equal(normalizeForRepeat(null), '');
  assert.equal(normalizeForRepeat(undefined), '');
});

test('P2 逐字重复会被认出来，只差标点也算', () => {
  const recent = ['空气管饱，主打一个低碳水', '你这表情是真的多诶'];
  assert.deepEqual(repeatedTexts(['空气管饱 主打一个低碳水！'], recent), ['空气管饱 主打一个低碳水！']);
  assert.deepEqual(repeatedTexts(['今天风挺大，出门记得加件外套'], recent), []);
});

test('P3 太短的语气词不算复读，避免把正常寒暄拦掉', () => {
  const recent = ['嗯', '哈哈', '好'];
  assert.equal(REPEAT_MIN_LENGTH, 4);
  assert.deepEqual(repeatedTexts(['嗯', '哈哈', '好的'], recent), []);
  // 同样短但刚好够长的，仍然要拦。
  assert.deepEqual(repeatedTexts(['哈哈好啊'], ['哈哈好啊']), ['哈哈好啊']);
});

test('P4 语义相近但字面不同不拦', () => {
  const recent = ['空气管饱，主打一个低碳水'];
  assert.deepEqual(repeatedTexts(['我这顿也没吃上，纯喝西北风'], recent), []);
  assert.deepEqual(repeatedTexts(['空气管饱，主打一个低碳水生活'], recent), []);
});

test('P5 只收集对方会话里自己发过的文字，忽略附件和入站消息', () => {
  const messages = [
    { sender: 'incoming', text: '对方说的话' },
    { sender: 'outgoing', text: '  第一条  ' },
    { sender: 'outgoing', text: '', media: { type: 'emoji' } },
    { sender: 'outgoing' },
    { sender: 'outgoing', text: '第二条' },
  ];
  assert.deepEqual(recentOutgoingTexts(messages), ['第一条', '第二条']);
  assert.deepEqual(recentOutgoingTexts(messages, 1), ['第二条']);
  assert.deepEqual(recentOutgoingTexts(null), []);
  assert.deepEqual(recentOutgoingTexts([{ sender: 'outgoing', text: '   ' }]), []);
});

test('P6 同一天第一次复读只记一次，第二次才放弃', () => {
  const day = '2026-11-23';
  const first = repeatSkipStep(undefined, day);
  assert.deepEqual({ count: first.count, gaveUp: first.gaveUp }, { count: 1, gaveUp: false });
  const second = repeatSkipStep(first, day);
  assert.deepEqual({ count: second.count, gaveUp: second.gaveUp }, { count: REPEAT_ATTEMPTS_PER_DAY, gaveUp: true });
  assert.equal(repeatGaveUp(second, day), true);
  assert.equal(repeatGaveUp(first, day), false);
});

test('P7 跨天自动重置，昨天的放弃不影响今天', () => {
  const yesterday = repeatSkipStep(repeatSkipStep(undefined, '2026-11-22'), '2026-11-22');
  assert.equal(yesterday.gaveUp, true);
  assert.equal(repeatGaveUp(yesterday, '2026-11-23'), false);
  const today = repeatSkipStep(yesterday, '2026-11-23');
  assert.deepEqual({ day: today.day, count: today.count, gaveUp: today.gaveUp }, { day: '2026-11-23', count: 1, gaveUp: false });
});

test('P8 计数异常时按第一次处理，不会一直放弃', () => {
  const day = '2026-11-23';
  for (const count of [undefined, null, -2, 1.5, '3', 0]) {
    const step = repeatSkipStep({ day, count }, day);
    assert.equal(step.count, 1, `count=${String(count)} 归一为 1`);
    assert.equal(step.gaveUp, false);
  }
  assert.equal(repeatGaveUp({ day, count: '9', gaveUp: true }, day), true, '字符串计数按数值比较');
  assert.equal(repeatGaveUp({ day, count: 1, gaveUp: true }, day), false, '没到上限不算放弃');
  assert.equal(repeatGaveUp(null, day), false);
});

test('P9 服务确实把复读防线接上了：提示词、发送前过滤、当天放弃三处都在', () => {
  const service = fs.readFileSync(path.join(root, 'chat-service.mjs'), 'utf8');
  const agent = fs.readFileSync(path.join(root, 'chat-agent.mjs'), 'utf8');
  assert.match(service, /avoidTexts: recentOutgoing/, '问候调用要把最近说过的话传给模型');
  assert.match(service, /repeatedTexts\(generated, recentOutgoing\)/, '发送前必须做逐字复读过滤');
  assert.match(service, /repeatGaveUp\(state\.repeats\[contact\.id\], day\)/, '当天已放弃的会话不再参与候选');
  assert.match(service, /proactive\.repeat_gave_up/, '放弃要给一次可查的事件');
  assert.match(agent, /【不要复读】/, '提示词里要明确禁止逐字重复');
});
