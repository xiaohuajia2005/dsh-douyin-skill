// 补答「抢发」防护：只读判断私信输入框里是不是有人正在写。
//
// 为什么需要：补答是在「对方已读但一直没回」的尾消息上补一次回复。这类会话很可能
// 正是本人正在手动处理的会话——输入框里已有半句话时，自动化插进去发一条，
// 既打断人，也会把本人的草稿清掉（sendMessage 的 clearStaleDraft）。
//
// 纯函数、零 I/O：判定与日志都交给调用方（chat-service），这里只回答「算不算人工在写」。
// 只有两个证据算数，按可信度排序：
//   1. 输入框里有附件（图片/文件弹窗）—— 一定是在准备发送，最强；
//   2. 输入框里有非空文字（零宽字符不算）—— 手动输入过。
//
// 2026-11-23：原来还有第三条「有焦点 且 页面有系统焦点 → 人正停在输入框里」，已删除。
// 实测证伪：专用 Edge 窗口最小化时，`document.hasFocus()` 仍然可能是 true，pageFocused
// 这个前置条件根本区分不出「人在写」和「自己发完留下的焦点」。结果是一条真实的待回消息
// （对方回「那不是狗吗？」）被当成「人工在写」每分钟跳过一次，十几分钟都没回出去。
// 真正要防的是「清掉别人的草稿」，草稿和附件两条已经覆盖；只是光标停在空输入框里，
// 不值得用永久不回复来换。发送前那道复查也还在，真的开始打字仍会被拦下。

export const MANUAL_COMPOSER_REASONS = Object.freeze({
  ATTACHMENT: 'attachment',
  DRAFT: 'draft',
});

// 与 chat-browser 的 readableDraft 用同一份零宽字符集：只由零宽字符组成的草稿不算人工输入。
const ZERO_WIDTH = /[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g;

const readable = value => String(value ?? '').replace(ZERO_WIDTH, '').trim();

export function composerGuard(state) {
  if (!state || typeof state !== 'object') return { manual: false, reason: null, detail: { readable: false } };
  const editorCount = Number(state.editorCount) || 0;
  const attachments = (Number(state.attachments) || 0) + (Number(state.fileModal) || 0);
  const draftLength = [...readable(state.draft)].length;
  const focused = state.focused === true;
  const pageFocused = state.pageFocused === true;
  // 只记录长度和布尔值，不把草稿正文带进日志。
  // focusOnly 只用于观察与日志：焦点不再单独构成「人工在写」的证据。
  const focusOnly = focused && draftLength === 0 && attachments === 0;
  const detail = { editorCount, draftLength, attachments, focused, pageFocused, focusOnly, readable: editorCount === 1 };
  // 输入框不是唯一一个（面板没展开、结构变了）时不做判断：交给发送前那道既有守卫去拒绝。
  if (editorCount !== 1) return { manual: false, reason: null, detail };
  if (attachments > 0) return { manual: true, reason: MANUAL_COMPOSER_REASONS.ATTACHMENT, detail };
  if (draftLength > 0) return { manual: true, reason: MANUAL_COMPOSER_REASONS.DRAFT, detail };
  return { manual: false, reason: null, detail };
}
