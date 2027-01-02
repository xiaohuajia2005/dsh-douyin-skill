// 2026-12-28 回归：模型多段回复（含换行）发送成功后，readConversationDom 把气泡里的换行
// 折叠成空格；旧 readback 却用 item.text === message.trim() 逐字比，永远不相等，
// 于是已送达也被判 CHAT_RECEIPT_UNCONFIRMED → delivery.uncertain / 联系人 paused。
// 这里锁住「回读文本按空白折叠比较」这个口径。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readbackComparable } from '../chat-browser.mjs';

test('B1 多段回复的换行与 DOM 折叠后的空格视为同一条', () => {
  const sent = '啊这，被骂这么久也太难扛了\n选题还没定下来吗';
  const dom = '啊这，被骂这么久也太难扛了 选题还没定下来吗';
  assert.equal(readbackComparable(sent), readbackComparable(dom));
});

test('B2 多段之间空行、首尾空白、全角空格都折叠', () => {
  assert.equal(readbackComparable('甲\n\n乙'), readbackComparable('甲 乙'));
  assert.equal(readbackComparable('  甲 \n 乙  '), readbackComparable('甲 乙'));
  assert.equal(readbackComparable('甲\u3000乙'), readbackComparable('甲 乙'));
});

test('B3 内容不同的回复仍然不相等（不能放过误配）', () => {
  assert.notEqual(readbackComparable('甲\n乙'), readbackComparable('甲 丙'));
  assert.notEqual(readbackComparable('甲\n乙'), readbackComparable('甲'));
});

test('B4 单行四文鱼式回复保持精确匹配', () => {
  assert.equal(readbackComparable('慢慢来吧，四文鱼，先一门一门弄'), readbackComparable('慢慢来吧，四文鱼，先一门一门弄'));
  assert.notEqual(readbackComparable('慢慢来吧，四文鱼，先一门一门弄'), readbackComparable('慢慢来吧，四文鱼，先一门一门弄！'));
});

test('B5 真实 12-28 失败样本：两条多段回复都是换行 vs 空格', () => {
  assert.equal(readbackComparable('啊，让AI选的选题，导师肯定一眼就看出来不对劲\n他自己是想要哪种方向啊'), readbackComparable('啊，让AI选的选题，导师肯定一眼就看出来不对劲 他自己是想要哪种方向啊'));
});
