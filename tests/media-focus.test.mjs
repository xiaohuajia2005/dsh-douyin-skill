// ============================================================
// 图会不会变成话题（2026-12-14）
//
// 两起现场都在同一个会话（皖江哈士奇）：
//   11-06「你好呀」+ 表情 → 「你好呀，哈士奇，这表情包挺有灵性的」；
//   12-14「还在数据准备阶段」+ 表情 → 「这猫眼睛都快睁不开了，还嘴硬说不熬夜呢」。
// 形状一样：描述图 + 给评价，话题从对方那句话岔到图上，对话开了个新分支。
//
// 这里锁判据本身：只有对方点明让看、问图里是什么、把图当话头说，图才算话题；
// 其余（表情陪话、纯表情、随手一张、文字自成一句）一律算陪衬。
// 判据只读对方原话，不看图里有什么，也不看我们自己上一句说了什么。
// ============================================================
import test from 'node:test';
import assert from 'node:assert/strict';
import { mediaFocusOf, mediaIsSubject, AMBIENT_MEDIA_RULE } from '../chat/media-focus.mjs';
import { buildChatPrompt } from '../agent/prompts.mjs';

test('F1 陪衬：表情配在话边上、纯表情、文字自成一句，都不算话题', () => {
  for (const text of [
    '你好呀', '还在数据准备阶段', '今天好累', '这都几点了', '怎么不回我信息',
    '你是干什么的', '刚下班，累死了', '我先去吃饭了', '好', '哈哈哈哈',
    '你认识我吗', '这个做起来太麻烦了，我要摆烂',
  ]) {
    assert.equal(mediaIsSubject(text), false, `不该当成话题：${text}`);
  }
});

test('F1 话题：让看、问图里是谁、把图当话头、把图当自己的东西摆出来', () => {
  for (const text of [
    '你看这图', '这是谁', '这表情包什么梗', '你看看这个', '这张照片拍得不错',
    '这是我今天做的菜', '表情包里那个人叫什么', '刚发的那个是啥', '帮我看一下这个',
    '这照片里的字读一下', '你认得吗',
    // 12-14 现场原话：先「这个你不认识吗」，再「你认识？那你知道他是谁吗」。
    '这个你不认识吗？', '你认识？那你知道他是谁吗？',
    // 同一天对方还在纠正它认错图，以及指着分享视频说话。
    '你看不出来这是熊大啊，我服了', '你怎么还在看这个视频',
  ]) {
    assert.equal(mediaIsSubject(text), true, `该当成话题却没当成：${text}`);
  }
});

test('F2 空文本、非字符串、超长文本一律按陪衬处理', () => {
  assert.equal(mediaIsSubject(''), false);
  assert.equal(mediaIsSubject('   '), false);
  assert.equal(mediaIsSubject(null), false);
  assert.equal(mediaIsSubject(42), false);
  assert.equal(mediaIsSubject('你看这图' + '腿'.repeat(600)), false, '超长文本不判，避免正则扫大段内容');
});

test('F2 只读对方原话：自己上一句说「这图」「这是谁」不把图变成话题', () => {
  const messages = [
    { sender: 'outgoing', text: '这图挺好看的，这是谁啊' },
    { sender: 'incoming', text: '今天好累' },
  ];
  assert.equal(mediaFocusOf(messages), 'ambient');
  assert.equal(mediaFocusOf([{ sender: 'incoming', text: '这是谁' }]), 'subject');
  assert.equal(mediaFocusOf([]), 'ambient');
  assert.equal(mediaFocusOf(undefined), 'ambient');
});

test('F2 多条消息合并判：图先发、下一句才追问，也算这一轮在说图', () => {
  const messages = [
    { sender: 'incoming', text: '' },
    { sender: 'incoming', text: '你看这个' },
  ];
  assert.equal(mediaFocusOf(messages), 'subject');
});

test('F3 陪衬说明要落在「接着对方说的事」上，不能只写「不要点评」', () => {
  assert.ok(AMBIENT_MEDIA_RULE.includes('不是本轮要聊的东西'));
  assert.ok(AMBIENT_MEDIA_RULE.includes('接着对方这句话本身正在说的事往下接'));
  assert.ok(!AMBIENT_MEDIA_RULE.includes('【'), '不能带标记，避免和内部规则块混淆');
});

test('F3 提示词写的是「点明才聊」，不是「表情一律不聊」', () => {
  const prompt = buildChatPrompt();
  assert.ok(prompt.includes('图要不要聊，看对方有没有点明'));
  assert.ok(prompt.includes('接着上一句正在聊的事往下说'));
  assert.ok(prompt.includes('不要点评、不要描述画面、不要夸图、不要问图'));
  assert.ok(prompt.includes('就就着画面回应'), '让看的时候仍要能聊图，不能一刀切成不聊');
});
