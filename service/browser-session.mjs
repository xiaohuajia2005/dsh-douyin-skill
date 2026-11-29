// service/browser-session.mjs —— 退出时留住专用浏览器，以及「浏览器/页面已经没了」的判定
//
// 为什么不能直接 browser.close()：playwright 的 connectOverCDP 没有公开的断开接口，三条路都试过
// （2026-11-24 实测 playwright-core 1.64）：
//   browser.close()               → 连 Edge 进程一起关掉，下次启动要重开窗口、重载抖音页面
//   browser._connection.close()   → Edge 和页面都活着，但同一个进程之后再 connectOverCDP 永久失败
//                                   （一直报 Target page, context or browser has been closed）
//   只丢引用、什么都不关           → 浏览器和页面都留着，同进程重连正常，代价是留一条 CDP 长连接
// 所以退出时选第三条：只放掉本地引用，Edge 和页面交给下次启动复用。
//
// 另一半是判定：Edge 被关掉以后，手里那些 page/locator 会抛
// 「locator.count: Target page, context or browser has been closed」这类没有 code 的原始错误。
// 这类错误是上一次连接的残留，不属于真实故障——按可恢复处理，等下一次自动重试即可。

export const BROWSER_GONE = 'BROWSER_GONE';
export const KEEP_BROWSER = 'keepBrowser';

// 退出/卸载时用的中止原因：带上 keepBrowser，让 onAbort 别把专用浏览器一起关掉。
export function shutdownAbortError(message = '专用入口正在退出，中止在途操作，专用浏览器保留。') {
  const error = new Error(message);
  error.keepBrowser = true;
  return error;
}

export function abortKeepsBrowser(signal) {
  return signal?.reason?.keepBrowser === true;
}

// 中止时的动作：平时把专用浏览器关掉，好让卡在 evaluate 上的调用立刻失败；
// 卸载/退出期间只放行，不关浏览器。两个来源都要认：
//   1) 显式中止原因带 keepBrowser（chat-service.close 这种）；
//   2) 控制器实例上的 detaching 标记（好友互动、自动观看这些各自 abort 的入口，
//      teardown 一开始就把它置上，见 BrowserController.close 与 dsh-plugin 的卸载段）。
// getBrowser 用函数而不是值，因为 this.browser 会被重连替换。
export function closeBrowserOnAbort(getBrowser, signal, detaching = false) {
  if (detaching || abortKeepsBrowser(signal)) return false;
  try { getBrowser?.()?.close?.()?.catch?.(() => {}); } catch { /* 关不掉也不该影响中止流程 */ }
  return true;
}

// 只认「目标已经不存在」这一族文案，别把导航引起的
// 「Execution context was destroyed」也算进来——那是页面正常跳转。
const GONE_PATTERNS = [
  /Target page, context or browser has been closed/i,
  /Target closed/i,
  /Browser has been closed/i,
  /Browser closed unexpectedly/i,
  /browser has been disconnected/i,
  /Page closed/i,
  /Session closed/i,
  /Connection closed/i,
];

export function isBrowserGoneMessage(message) {
  const text = String(message ?? '');
  return GONE_PATTERNS.some((pattern) => pattern.test(text));
}

// 就地补一个 BROWSER_GONE 语义码，方便上层按 code 分支；已有 code 的错误不动。
// 返回同一个对象，方便写成 catch (error) { markBrowserGone(error); ... }
export function markBrowserGone(error) {
  if (!error || typeof error !== 'object') return error;
  if (error.code) return error;
  if (isBrowserGoneMessage(error.message)) error.code = BROWSER_GONE;
  return error;
}

// 启动/轮询里「等会儿再来就行」的错误码，一律记 deferred 而不是 start_failed。
const RECOVERABLE_START_CODES = new Set([
  'CHAT_FOREGROUND',
  'BROWSER_NOT_RUNNING',
  'CHAT_PAGE_NOT_OPEN',
  'CHAT_PAGE_LEFT_DOUYIN',
  BROWSER_GONE,
]);

export function isRecoverableStart(codeOrError) {
  const code = typeof codeOrError === 'string' ? codeOrError : codeOrError?.code;
  return RECOVERABLE_START_CODES.has(code);
}
