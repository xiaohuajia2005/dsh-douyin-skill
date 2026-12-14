// 2026-12-14：这张图要不要聊，看对方有没有开口让看。
//
// 病史一（皖江哈士奇 11-06）：对方「你好呀」带一个表情，回复「你好呀，哈士奇，这表情包挺有灵性的」。
// 表情只是语气，被当成了本轮话题。
// 病史二（12-14 同一个人再报）：聊着聊着开始点评表情包里的内容——「这猫眼睛都快睁不开了」，
// 还顺手补了对方没说过的前提。这类回复的共同形状是「描述图 + 给评价」，
// 话题从对方那句话岔到图上，对话等于开了个新分支。
//
// 只按媒体类型区分不够：照片也会被这样点评。真正的判据是对方这句话有没有指向图——
// 让看、问图里是什么、把图当话头说。没有，就说明图只是这句话的陪衬。
//
// 判不出、超长、纯图无字，一律算陪衬：宁可少聊图，也不要岔开对方正在说的事。

// 直接指向这张图本身。命中就说明对方在说图（「这图」「这张照片」「表情包里」「刚发的那个」）。
const POINT_AT = /(?:这|那|上)(?:张|幅|条|个)?\s*(?:图|照片|相片|表情包?|贴图|截图|动图|画面|头像|视频|作品)|(?:图|照片|相片|表情包?|贴图|截图|动图|画面)(?:里|上|中)|(?:刚发|刚传|刚才发)(?:的|那个)/u;
// 问图里是什么。只收指向图的问法，不收「你是谁」「叫什么」这类泛问。
const ASK_CONTENT = /(?:这是谁|这谁|图上是谁|里面是谁|[他她]是谁|那是谁|什么梗|啥梗|哪个角色|哪部|出处|认得吗|认识吗|认识不|认识\s*[？?]|认得出|像不像|猜猜这是)/u;
// 「你看这个」「瞅瞅这张」：让看的动作必须紧跟指示词，否则「你看我今天多累」会被误判成让看图。
const LOOK_THIS = /(?:你看|看一?下|看看|瞅瞅|瞧瞧|认一?下|认认)(?:看)?\s*(?:这|那)/u;
// 对方把图当自己的东西摆出来：「这是我今天做的」「我拍的」。
const DEMONSTRATE = /(?:这是我|我拍的|我做的|我画的|我写的|我养的|我买的|我家的)/u;
// 对方在纠正你认错图（「你看不出来这是熊大啊」）。已经是关于这张图的对话了，不能当没看见。
const CORRECT_VISUAL = /(?:看不出来|看不出)/u;

const MAX_TEXT = 500;

// 返回 'subject'（图是本轮话题）或 'ambient'（图只是语气/陪衬）。
export function mediaFocusOf(messages = []) {
  if (!Array.isArray(messages)) return 'ambient';
  const text = messages
    .filter(message => message?.sender === 'incoming' && typeof message.text === 'string')
    .slice(-4)
    .map(message => message.text.trim())
    .filter(Boolean)
    .join(' ')
    .slice(0, MAX_TEXT);
  return mediaIsSubject(text) ? 'subject' : 'ambient';
}

// 单句判定，导出给测试与其它调用方。
export function mediaIsSubject(text) {
  if (typeof text !== 'string') return false;
  const value = text.trim();
  if (!value || value.length > MAX_TEXT) return false;
  return POINT_AT.test(value) || ASK_CONTENT.test(value) || LOOK_THIS.test(value) || DEMONSTRATE.test(value) || CORRECT_VISUAL.test(value);
}

// 陪衬时贴在这条媒体资料旁边的话。它和提示词里的语用规则是一件事的两半：
// 提示词讲原则，这里讲这一张具体怎么处理。
export const AMBIENT_MEDIA_RULE = '这张图只是对方这句话的陪衬（表情、贴图、随手配图），不是本轮要聊的东西。'
  + '你看得见它是什么，但不要点评、不要描述画面、不要夸它、不要问它，也不要把它变成新话题；'
  + '接着对方这句话本身正在说的事往下接。只有对方在让看或问图时才谈图。';
