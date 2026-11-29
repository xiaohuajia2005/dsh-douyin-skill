import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BROWSER_GONE, KEEP_BROWSER, shutdownAbortError, abortKeepsBrowser, closeBrowserOnAbort,
  isBrowserGoneMessage, markBrowserGone, isRecoverableStart,
} from '../service/browser-session.mjs';
import { createShutdownBudget } from '../service/shutdown-budget.mjs';

const keepAlive = setInterval(() => {}, 1000);
test.after(() => clearInterval(keepAlive));

// B1–B5：判定层。真实的报错文案取自 2026-11-24 的 service.start_failed 事件，
// 当时它被当成普通故障，把「上一次连接的残留」写成了启动失败。
test('B1 退出用的中止原因带 keepBrowser 标记', () => {
  const reason = shutdownAbortError();
  assert.ok(reason instanceof Error);
  assert.equal(reason.keepBrowser, true);
  assert.equal(reason[KEEP_BROWSER], true);
});

test('B2 只有带标记的中止才保留浏览器', () => {
  const ordinary = new AbortController();
  ordinary.abort(new Error('用户停止私信自动回复。'));
  assert.equal(abortKeepsBrowser(ordinary.signal), false);
  assert.equal(abortKeepsBrowser(undefined), false);
  assert.equal(abortKeepsBrowser(new AbortController().signal), false);

  const shuttingDown = new AbortController();
  shuttingDown.abort(shutdownAbortError());
  assert.equal(abortKeepsBrowser(shuttingDown.signal), true);
});

test('B3 中止时按原因决定要不要关浏览器', () => {
  const closed = [];
  const browser = { close: () => { closed.push('closed'); return Promise.resolve(); } };

  const ordinary = new AbortController();
  ordinary.abort(new Error('用户停止私信自动回复。'));
  assert.equal(closeBrowserOnAbort(() => browser, ordinary.signal), true);
  assert.deepEqual(closed, ['closed']);

  const shuttingDown = new AbortController();
  shuttingDown.abort(shutdownAbortError());
  assert.equal(closeBrowserOnAbort(() => browser, shuttingDown.signal), false);
  assert.deepEqual(closed, ['closed'], '退出时的中止不该再关一次浏览器');
});

test('B4 浏览器关闭的报错文案能认出来，导航引起的上下文销毁不算', () => {
  assert.equal(isBrowserGoneMessage('locator.count: Target page, context or browser has been closed'), true);
  assert.equal(isBrowserGoneMessage('page.evaluate: Target page, context or browser has been closed'), true);
  assert.equal(isBrowserGoneMessage('browserContext.newPage: Target closed'), true);
  assert.equal(isBrowserGoneMessage('Protocol error (Runtime.callFunctionOn): Target closed.'), true);
  // 页面正常跳转会销毁执行上下文，这是可重试的正常情况，不能算「浏览器没了」。
  assert.equal(isBrowserGoneMessage('Execution context was destroyed, most likely because of a navigation'), false);
  assert.equal(isBrowserGoneMessage('没有找到 DeepSeek API Key。'), false);
  assert.equal(isBrowserGoneMessage(undefined), false);
});

test('B5 补语义码：没有 code 才补，已有 code 不动', () => {
  const raw = new Error('locator.count: Target page, context or browser has been closed');
  assert.equal(markBrowserGone(raw).code, BROWSER_GONE);

  const coded = Object.assign(new Error('专用浏览器未运行，未自动打开回复页。'), { code: 'BROWSER_NOT_RUNNING' });
  assert.equal(markBrowserGone(coded).code, 'BROWSER_NOT_RUNNING');

  const unrelated = new Error('没有找到 DeepSeek API Key。');
  assert.equal(markBrowserGone(unrelated).code, undefined);
  assert.equal(markBrowserGone(null), null);
  assert.equal(markBrowserGone('字符串也不该炸'), '字符串也不该炸');
});

test('B6 可恢复判定：把重试就能好的错误和真故障分开', () => {
  for (const code of ['CHAT_FOREGROUND', 'BROWSER_NOT_RUNNING', 'CHAT_PAGE_NOT_OPEN', 'CHAT_PAGE_LEFT_DOUYIN', BROWSER_GONE]) {
    assert.equal(isRecoverableStart(code), true, code + ' 应当按可恢复处理');
  }
  assert.equal(isRecoverableStart('CHAT_LOGIN_REQUIRED'), false);
  assert.equal(isRecoverableStart({ code: undefined }), false);
  assert.equal(isRecoverableStart(undefined), false);
  // 直接传原始错误也要能判——轮询里的 catch 就是拿到什么都没有的对象
  assert.equal(isRecoverableStart(markBrowserGone(new Error('Target page, context or browser has been closed'))), true);
});

// B11 卸载期间其他入口的中止（好友互动、自动观看、续火花）不带 keepBrowser 标记，
// 靠控制器的 detaching 标记兜住——teardown 一开始同步置上。
test('B11 卸载期间任何中止都不关浏览器，标记清掉后恢复', () => {
  const closed = [];
  const browser = { close: () => { closed.push('closed'); return Promise.resolve(); } };
  // 这一次故意给一个「普通」中止原因，模拟好友互动/自动观看自己的 abort
  const plain = new AbortController();
  plain.abort(new Error('好友互动入口已关闭。'));
  assert.equal(closeBrowserOnAbort(() => browser, plain.signal, true), false);
  assert.deepEqual(closed, []);

  const after = new AbortController();
  after.abort(new Error('用户停止私信自动回复。'));
  assert.equal(closeBrowserOnAbort(() => browser, after.signal, false), true);
  assert.deepEqual(closed, ['closed'], '清掉标记后普通中止仍要关浏览器');
});

// B12 浏览器对象自己抛错时，中止流程不能被它带崩
test('B12 关浏览器失败不影响中止流程', () => {
  const boom = { close: () => { throw new Error('CDP 已经断了'); } };
  const signal = new AbortController();
  signal.abort(new Error('用户停止私信自动回复。'));
  assert.doesNotThrow(() => closeBrowserOnAbort(() => boom, signal.signal));
  assert.equal(closeBrowserOnAbort(() => null, signal.signal), true);
});

// B7–B8：Controller 这一层。浏览器一旦调 close() 就连 Edge 一起关，退出时只该放手。
const { BrowserController } = await import('../core.mjs');

function fakeController(browser) {
  const fake = Object.create(BrowserController.prototype);
  Object.assign(fake, {
    limitsEnabled: false, queue: Promise.resolve(), storyboardFrames: null, cancelLimitsWatch: null,
    sparkPromise: null, commentsPromise: null, commenterPromise: null, chatPromise: null, forwarderPromise: null,
    memory: null, browser, page: { url: () => 'https://www.douyin.com/' },
  });
  return fake;
}

test('B7 退出时只放掉引用，不调用 browser.close()', async () => {
  let closeCalls = 0;
  const browser = { isConnected: () => true, close: () => { closeCalls += 1; return Promise.resolve(); } };
  const fake = fakeController(browser);
  const kept = fake.detachBrowser();
  assert.deepEqual(kept, { kept: true });
  assert.equal(closeCalls, 0);
  assert.equal(fake.browser, null);
  assert.equal(fake.page, null);
});

test('B8 close({keepBrowser}) 走放手那条路，默认仍然关浏览器', async () => {
  let closeCalls = 0;
  const browser = { isConnected: () => true, close: () => { closeCalls += 1; return Promise.resolve(); } };

  const keptRun = fakeController(browser);
  await BrowserController.prototype.close.call(keptRun, { budget: createShutdownBudget({ totalMs: 800 }), keepBrowser: true });
  assert.equal(closeCalls, 0, 'keepBrowser 时不该关专用浏览器');
  assert.equal(keptRun.browser, null);
  assert.equal(keptRun.detaching, true, '关闭期间的中止也要认出「正在放手」');

  const normalRun = fakeController(browser);
  await BrowserController.prototype.close.call(normalRun, { budget: createShutdownBudget({ totalMs: 800 }) });
  assert.equal(closeCalls, 1, '默认行为不变：非退出场景仍然关浏览器');
});

// B9–B10：chat-service 这一层。以前关 DSH 时这里会 abort 掉在途操作并把浏览器一起关掉。
const { ChatService } = await import('../chat-service.mjs');

function fakeChatService() {
  const fake = Object.create(ChatService.prototype);
  const abort = new AbortController();
  const seen = { browserClose: [], stopLog: [] };
  Object.assign(fake, {
    busy: false, starting: null, groupVideos: null, runId: 'run-1', abort,
    groupVideoDrain: null, notificationsTask: null, notificationCleanup: null, inspectorPromise: null,
    policy: { enabled: true }, watermarks: { contacts: {} }, stopContext: null,
    stopPolling: () => seen.stopLog.push('stopPolling'),
    persist: () => seen.stopLog.push('persist'),
    clearReplyQualifications: () => seen.stopLog.push('clear'),
    log: (name) => seen.stopLog.push(name),
    release: () => seen.stopLog.push('release'),
    worker: () => ({ owned: true }),
    state: () => ({ running: false }),
    browser: { close: async (options) => { seen.browserClose.push(options); } },
  });
  return { fake, seen };
}

test('B9 close({keepBrowser}) 时中止原因带标记、浏览器拿到 keepBrowser', async () => {
  const { fake, seen } = fakeChatService();
  await ChatService.prototype.close.call(fake, { budget: createShutdownBudget({ totalMs: 800 }), keepBrowser: true });
  assert.equal(fake.abort.signal.reason?.keepBrowser, true, '中止原因要带上 keepBrowser，onAbort 才不会关浏览器');
  assert.equal(seen.browserClose.at(-1)?.keepBrowser, true);
  assert.ok(seen.stopLog.includes('service.stopped'));
});

test('B10 普通停止不带标记，浏览器照旧关掉', async () => {
  const { fake, seen } = fakeChatService();
  await ChatService.prototype.close.call(fake, { budget: createShutdownBudget({ totalMs: 800 }) });
  assert.equal(fake.abort.signal.reason?.keepBrowser, undefined);
  assert.equal(fake.abort.signal.reason?.message, '用户停止私信自动回复。');
  assert.equal(seen.browserClose.at(-1)?.keepBrowser, false);
});
