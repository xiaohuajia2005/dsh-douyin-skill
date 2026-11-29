import test from 'node:test';
import assert from 'node:assert/strict';
import { revealManagedWindow } from '../browser-launcher.mjs';

// 显式打开浏览器时必须真的能看到窗口：CDP 的 bringToFront 只激活标签，不会取消最小化。
function harness({ before = 'minimized', after = null, send } = {}) {
  const calls = [], detached = [];
  const state = { current: before };
  const pageSession = {
    send: async (command, params) => {
      calls.push([command, params]);
      if (send) return send(command, params, calls);
      if (command === 'Target.getTargetInfo') return { targetInfo: { targetId: 'target-1' } };
      throw new Error(`未预期的页面命令 ${command}`);
    },
    detach: async () => { detached.push('page'); },
  };
  const browserSession = {
    send: async (command, params) => {
      calls.push([command, params]);
      if (command === 'Browser.getWindowForTarget') return { windowId: 7 };
      if (command === 'Browser.getWindowBounds') return { bounds: { windowId: 7, windowState: state.current } };
      if (command === 'Browser.setWindowBounds') { state.current = after || params.bounds.windowState; return {}; }
      throw new Error(`未预期的浏览器命令 ${command}`);
    },
    detach: async () => { detached.push('browser'); },
  };
  const browser = { newBrowserCDPSession: async () => browserSession };
  const page = { context: () => ({ browser: () => browser }), isClosed: () => false };
  return { page, calls, detached, state, options: { newPageSession: async () => pageSession, newBrowserSession: async () => browserSession } };
}

test('最小化的专用窗口在打开时还原为普通状态', async () => {
  const { page, calls, state, options } = harness({ before: 'minimized' });
  const result = await revealManagedWindow(page, options);
  assert.deepEqual(result, { revealed: true, windowState: 'normal' });
  assert.equal(state.current, 'normal');
  const set = calls.filter(([command]) => command === 'Browser.setWindowBounds');
  assert.equal(set.length, 1);
  assert.deepEqual(set[0][1], { windowId: 7, bounds: { windowState: 'normal' } });
});

test('普通状态的窗口不做任何改动', async () => {
  const { page, calls, options } = harness({ before: 'normal' });
  assert.deepEqual(await revealManagedWindow(page, options), { revealed: false, windowState: 'normal' });
  assert.equal(calls.filter(([command]) => command === 'Browser.setWindowBounds').length, 0);
});

test('最大化和全屏都保留用户自己的窗口选择', async () => {
  for (const state of ['maximized', 'fullscreen']) {
    const { page, calls, options } = harness({ before: state });
    assert.deepEqual(await revealManagedWindow(page, options), { revealed: false, windowState: state });
    assert.equal(calls.filter(([command]) => command === 'Browser.setWindowBounds').length, 0);
  }
});

test('还原后仍是最小化时如实报告失败', async () => {
  const { page, options } = harness({ before: 'minimized', after: 'minimized' });
  assert.deepEqual(await revealManagedWindow(page, options), { revealed: false, windowState: 'minimized' });
});

test('两个 CDP 会话都会在结束时释放', async () => {
  const { page, detached, options } = harness({ before: 'minimized' });
  await revealManagedWindow(page, options);
  assert.deepEqual(detached.sort(), ['browser', 'page']);
});

test('已取消的打开不再操作窗口', async () => {
  const { page, calls, options } = harness({ before: 'minimized' });
  const controller = new AbortController(); controller.abort();
  await assert.rejects(() => revealManagedWindow(page, { ...options, signal: controller.signal }));
  assert.deepEqual(calls, []);
});

test('页面已关闭或没有浏览器时安全返回', async () => {
  const closed = { context: () => ({ browser: () => null }), isClosed: () => true };
  assert.deepEqual(await revealManagedWindow(closed, {}), { revealed: false, windowState: null });
});
