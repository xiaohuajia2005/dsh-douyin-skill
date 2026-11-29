// ============================================================
// 评论输入区"弄出来"这一步的守卫（1.4.35）
//
// 背景：2026-11-05 起 24 次评论里 23 次 not-sent，其中"当前页面没有唯一可核对的
// 评论输入框"占绝大多数，且都死在 100–300ms——远早于任何点击。现场核对后确认：
// 观看是从推荐流开始的，推荐流的评论区默认折叠，页面上压根没有输入框；
// 而 post() 只做了一次单点检查，没有等、也没有把评论区打开或换页。
//
// 这里锁住三件事：
//   1. 页面判定必须命中详情页而非推荐流（口径错就等于永远导航）；
//   2. 没有输入框时必须走一次"按作品直达详情页"，且导航前先重新核对作品与身份；
//   3. 导航后仍拿不到输入区要在时限内放弃，不能把评论流程挂死。
// ============================================================
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { commentComposerPlan, ensureCommentComposer, isVideoDetailUrl } from '../comment-browser.mjs';
import { COMMENT_TIMING } from '../comment/timing.mjs';

const VIDEO_ID = '7704449974918024475';
const FEED = 'https://www.douyin.com/?recommend=1';
const DETAIL = `https://www.douyin.com/video/${VIDEO_ID}`;

test('O1 只有本作品的详情页链接才算详情页', () => {
  assert.equal(isVideoDetailUrl(DETAIL, VIDEO_ID), true);
  assert.equal(isVideoDetailUrl(`${DETAIL}/`, VIDEO_ID), true);
  assert.equal(isVideoDetailUrl(`${DETAIL}?previous_page=feed`, VIDEO_ID), true);
  // 别人家域名、别的作品、推荐流、模态参数都不算——否则会在错误的页面上干等。
  assert.equal(isVideoDetailUrl(DETAIL.replace('douyin.com', 'douyin.com.evil.test'), VIDEO_ID), false);
  assert.equal(isVideoDetailUrl(DETAIL.replace('douyin.com', 'www.douyin.com@evil.test'), VIDEO_ID), false);
  assert.equal(isVideoDetailUrl('https://www.douyin.com/video/7000000000000000000', VIDEO_ID), false);
  assert.equal(isVideoDetailUrl(FEED, VIDEO_ID), false);
  assert.equal(isVideoDetailUrl(`https://www.douyin.com/?modal_id=${VIDEO_ID}`, VIDEO_ID), false);
  assert.equal(isVideoDetailUrl('https://www.douyin.com/video/abc', VIDEO_ID), false);
  assert.equal(isVideoDetailUrl('not a url', VIDEO_ID), false);
  assert.equal(isVideoDetailUrl(null, VIDEO_ID), false);
  assert.equal(isVideoDetailUrl(DETAIL, 'not-an-id'), false);
});

test('O2 决策：已有输入框不动，已在详情页只等，其余先导航', () => {
  assert.equal(commentComposerPlan({ composerPresent: true, url: FEED, expectedVideoId: VIDEO_ID }), 'ready');
  assert.equal(commentComposerPlan({ composerPresent: false, url: DETAIL, expectedVideoId: VIDEO_ID }), 'wait');
  assert.equal(commentComposerPlan({ composerPresent: false, url: FEED, expectedVideoId: VIDEO_ID }), 'navigate');
});

test('O3 输入框已经在：不导航、不多花一次往返', async () => {
  let navigated = 0, checked = 0;
  const result = await ensureCommentComposer({}, VIDEO_ID, async () => { checked++; }, undefined, {
    present: async () => true,
    currentUrl: () => FEED,
    navigate: async () => { navigated++; },
    wait: async () => {},
  });
  assert.deepEqual(result, { opened: true, navigated: false });
  assert.equal(navigated, 0, '已经有输入框却还导航，等于把正在看的作品换掉');
  assert.equal(checked, 0);
});

test('O4 推荐流里没有输入框：按作品直达详情页，导航前先核对作品与身份', async () => {
  const order = [];
  let present = false, url = FEED;
  const result = await ensureCommentComposer({}, VIDEO_ID, async () => { order.push('check'); }, undefined, {
    present: async () => present,
    ready: async () => true,
    currentUrl: () => url,
    navigate: async value => { order.push(`navigate:${value}`); url = value; present = true; },
    wait: async () => {},
  });
  assert.deepEqual(result, { opened: true, navigated: true });
  assert.deepEqual(order, ['check', `navigate:${DETAIL}`], '导航前必须重新核对一次作品、身份与遮挡');
});

test('O5 已经在详情页：只等挂载，不重复导航', async () => {
  let navigated = 0, ticks = 0;
  const result = await ensureCommentComposer({}, VIDEO_ID, async () => {}, undefined, {
    present: async () => ++ticks > 3,
    ready: async () => true,
    currentUrl: () => DETAIL,
    navigate: async () => { navigated++; },
    wait: async () => {},
  });
  assert.deepEqual(result, { opened: true, navigated: false });
  assert.equal(navigated, 0);
});

test('O6 导航后一直没等到输入区：到时限就放弃，不能把评论挂死', async () => {
  let clock = 0, waits = 0;
  const result = await ensureCommentComposer({}, VIDEO_ID, async () => {}, undefined, {
    present: async () => false,
    ready: async () => true,
    currentUrl: () => FEED,
    navigate: async () => {},
    wait: async ms => { waits++; clock += ms; },
    now: () => clock,
  });
  assert.equal(result.opened, false);
  assert.equal(result.navigated, true);
  assert.ok(waits > 0, '至少要轮询过，不能只查一次就判死');
  assert.ok(clock >= COMMENT_TIMING.composerTimeoutMs, '等待时长不足 composerTimeoutMs');
});

test('O7 导航本身失败：直接放弃并标出来源，不当作"页面没有输入框"', async () => {
  const result = await ensureCommentComposer({}, VIDEO_ID, async () => {}, undefined, {
    present: async () => false,
    currentUrl: () => FEED,
    navigate: async () => { throw new Error('net::ERR_INTERNET_DISCONNECTED'); },
    wait: async () => {},
  });
  assert.deepEqual(result, { opened: false, navigated: true, reason: 'navigate-failed' });
});

test('O8 输入区出现但播放器还没就绪：继续等，不带着未就绪的页面去点击', async () => {
  let presentCalls = 0, readyCalls = 0, navigated = 0;
  const result = await ensureCommentComposer({}, VIDEO_ID, async () => {}, undefined, {
    present: async () => ++presentCalls > 2,
    ready: async () => ++readyCalls > 2,
    currentUrl: () => DETAIL,
    navigate: async () => { navigated++; },
    wait: async () => {},
  });
  assert.deepEqual(result, { opened: true, navigated: false });
  assert.equal(navigated, 0, '已在详情页就不该再导航一次');
  assert.ok(readyCalls >= 3, '播放器没就绪就往下走，会在 assertVideo 处再死一次');
});

test('O9 等待上限必须明显长于激活窗口，否则"等评论区渲染"等于没等', () => {
  assert.ok(COMMENT_TIMING.composerTimeoutMs >= 5000, `composerTimeoutMs=${COMMENT_TIMING.composerTimeoutMs} 短于评论区的渲染时间（实测约 3s）`);
  assert.ok(COMMENT_TIMING.composerTimeoutMs >= COMMENT_TIMING.activationTimeoutMs * 4, '把详情页加载藏在激活窗口里会静默失败');
});

test('O10 post() 里必须先保证输入区存在，再去激活它', () => {
  const source = readFileSync(new URL('../comment-browser.mjs', import.meta.url), 'utf8');
  const body = source.slice(source.indexOf('  async post('));
  const ensure = body.indexOf('await ensureCommentComposer(page, expectedVideoId, checkPage, signal)');
  const activate = body.indexOf('await activateCommentEditor(page, expectedVideoId, checkPage, signal)');
  assert.ok(ensure > 0, 'post() 没有调用 ensureCommentComposer');
  assert.ok(activate > ensure, '激活之前必须先确保输入区存在');
  assert.ok(body.includes('if (composer.navigated) await checkPage()'), '导航过页面必须重新核对作品与身份');
});
