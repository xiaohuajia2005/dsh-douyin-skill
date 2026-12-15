// agent/prompts.mjs —— 提示词装配（迭代 1/2 从 chat-agent.mjs 抽出）
//
// 职责：从 config/behavior.json 读行为规则文案，拼装成与重构前**逐字节一致**的提示词段。
// 契约：tests/ 下对照测试用 tests/fixtures/ 里冻结的重构前原文做逐字节比对，
//       所以"改文案"只应发生在 config/behavior.json，测试失败 = 文案被无意识改动。
// 注意：chat-agent.mjs 顶层常量在模块加载时求值一次，改配置需重启插件生效。
import { behaviorConfig } from '../config/loader.mjs';

// 段落顺序是提示词语义的一部分，显式声明而不是依赖 JSON 键序。
const PARAGRAPH_ORDER = [
  'boundary', 'personaCard', 'personaCardRole', 'languageStyle', 'rhythm',
  'mediaReaction', 'emojiPragmatics', 'multiPart', 'metadataScope', 'realWorldActions',
  'noFalseStatus', 'promptInjection', 'outputContract',
];

export function buildChatPrompt() {
  const paragraphs = behaviorConfig().chat.promptParagraphs;
  return PARAGRAPH_ORDER.map(key => {
    const value = paragraphs[key];
    if (typeof value !== 'string') throw new Error(`config/behavior.json 缺少段落 chat.promptParagraphs.${key}`);
    return value;
  }).join('\n');
}

export function buildUncertaintyRule() {
  return [
    '不确定就别编（硬规则）：',
    '1. 话题涉及不确定的新名词、新梗、新热点、新人物，且手上没有可靠来源（知识库、已核实资料、当前消息本身能证明的内容）时，禁止编造它的定义、出处、时间、热度、作者或身份。',
    '2. 这种时候只能说两件事之一：反问确认，例如「这个我还没跟上，是哪个呀？」；或明确说「不太确定，别误导你」。',
    '3. 不要用「听说」「好像是」「据说是」带过；不要补具体日期、出处、数据；不要拿相似的东西硬套。',
    '4. 有把握的部分正常答；不确定的部分单独说不确定，不混在一起说。',
  ].join('\n');
}

export function buildEmojiGuidance(allowedEmoji) {
  const guidance = behaviorConfig().emoji.guidance;
  if (typeof guidance !== 'string') throw new Error('config/behavior.json 缺少 emoji.guidance');
  return guidance + JSON.stringify(allowedEmoji);
}

// 联网查证：只在真的需要认出具体专名时让模型喊一次查，查到后重答一轮。
export function searchEnabled() {
  return behaviorConfig().search?.enabled !== false;
}

export function buildSearchGuidance() {
  const guidance = behaviorConfig().search?.guidance;
  if (typeof guidance !== 'string') throw new Error('config/behavior.json 缺少 search.guidance');
  return guidance;
}

// ---- 迭代 2：说话方式 / 主动开口 / 观看决策 ----

export function buildStyleGuide() {
  const value = behaviorConfig().styleGuide;
  if (typeof value !== 'string') throw new Error('config/behavior.json 缺少 styleGuide');
  return value;
}

export function buildProactiveGuidance() {
  const value = behaviorConfig().proactive?.guidance;
  if (typeof value !== 'string') throw new Error('config/behavior.json 缺少 proactive.guidance');
  return value;
}

// kind === 'reply-pending' → 接上对方最后一条；
// kind === 'stale-greet' → 对方沉默太久，重新开话头，绝不接旧句子；
// 其余值（含 'greet'）→ 全新问候。
// 分支条件与重构前的三元表达式保持一致，不要"顺手"改成枚举校验。
export function buildProactiveOpening(kind, lastText) {
  const openings = behaviorConfig().proactive?.openings;
  const pick = kind === 'reply-pending' ? openings?.replyPending : kind === 'stale-greet' ? openings?.stale : openings?.greet;
  if (typeof pick?.template !== 'string' || typeof pick?.emptyLastText !== 'string') {
    throw new Error('config/behavior.json 缺少 proactive.openings 模板');
  }
  // 用函数形式替换：lastText 可能含 $& 等 String.replace 特殊序列，必须按字面插入，
  // 与原模板字符串 `${proactiveLastText || '默认值'}` 的语义保持一致。
  const value = lastText || pick.emptyLastText;
  return pick.template.replace('{{lastText}}', () => value);
}

export function buildWatchDecisionPrompt(watchContext) {
  const value = behaviorConfig().watch?.systemPrompt;
  if (typeof value !== 'string') throw new Error('config/behavior.json 缺少 watch.systemPrompt');
  return value + JSON.stringify(watchContext);
}

// ---- 迭代 3：子任务 system 与记忆整理模板 ----

export function buildMemoryExtractPrompts({ known, history } = {}) {
  const conf = behaviorConfig().memory;
  const system = conf?.extractSystem;
  const template = conf?.extractUser?.template;
  const emptyKnown = conf?.extractUser?.emptyKnown;
  if (typeof system !== 'string' || typeof template !== 'string' || typeof emptyKnown !== 'string') {
    throw new Error('config/behavior.json 缺少 memory.extractSystem / extractUser');
  }
  // 与原模板 `${known || '（空）'}` / `${history}` 同义；函数形式替换防止 $& 被当替换模式
  const user = template
    .replace('{{known}}', () => known || emptyKnown)
    .replace('{{history}}', () => history);
  return { system, user };
}

export function buildVideoDescribeSystem() {
  const value = behaviorConfig().video?.describeSystem;
  if (typeof value !== 'string') throw new Error('config/behavior.json 缺少 video.describeSystem');
  return value;
}

export function buildVideoMetadataPrefix() {
  const value = behaviorConfig().video?.metadataPrefix;
  if (typeof value !== 'string') throw new Error('config/behavior.json 缺少 video.metadataPrefix');
  return value;
}

export function buildSimplifySystem() {
  const value = behaviorConfig().simplify?.system;
  if (typeof value !== 'string') throw new Error('config/behavior.json 缺少 simplify.system');
  return value;
}

// 画面核对：识别遍用窄提示词（不掺人格、表情、社交规则），回复遍只追加"能说什么名字"的硬规则。
// 两段都从 config/behavior.json 读，改口径不用碰代码。
export function buildVisualIdentifySystem() {
  const value = behaviorConfig().visual?.identifySystem;
  if (typeof value !== 'string' || !value.trim()) throw new Error('config/behavior.json 缺少 visual.identifySystem');
  return value;
}

export function buildVisualReplyRule(payload) {
  const rule = behaviorConfig().visual?.replyRule;
  if (typeof rule !== 'string' || !rule.trim()) throw new Error('config/behavior.json 缺少 visual.replyRule');
  // 2026-12-03：unverified 候选名不再原样交给模型——规则说“不许说”，但把名字放进提示词
  // 等于告诉模型“有这么个候选”，它仍会照念（实测把贝蒙斯坦说成哥莫拉）。只报数量。
  const { verified = [], unverified = [], ...rest } = payload || {};
  return rule + JSON.stringify({ ...rest, verified, unverifiedCount: Array.isArray(unverified) ? unverified.length : 0 });
}
