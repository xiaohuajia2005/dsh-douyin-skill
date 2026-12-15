// tests/own-cleanup-exit-code.test.mjs —— 卸载时只清本插件已知清理错误（2026-12-15 审计）
import test from 'node:test';
import assert from 'node:assert/strict';
import { ownCleanupExitCode } from '../service/exit-trace.mjs';

test('E1 清理没失败时不动任何退出码（包括会话期间别人设上的非零码）', () => {
  assert.equal(ownCleanupExitCode({ before: 0, after: 1, cleanupFailed: false }), undefined);
  assert.equal(ownCleanupExitCode({ before: 1, after: 1, cleanupFailed: false }), undefined);
  assert.equal(ownCleanupExitCode({ before: 0, after: 0, cleanupFailed: false }), undefined);
});

test('E2 清理失败把退出码从干净变非零：认定是本插件，返回该码供调用方归零', () => {
  assert.equal(ownCleanupExitCode({ before: 0, after: 1, cleanupFailed: true }), 1);
  assert.equal(ownCleanupExitCode({ before: undefined, after: 2, cleanupFailed: true }), 2);
  assert.equal(ownCleanupExitCode({ before: null, after: 1, cleanupFailed: true }), 1);
});

test('E3 非零退出码不是本插件清理造成的：不清掉，保留原值', () => {
  assert.equal(ownCleanupExitCode({ before: 1, after: 1, cleanupFailed: true }), undefined, '卸载前已经是 1，不能无条件归零');
  assert.equal(ownCleanupExitCode({ before: 2, after: 1, cleanupFailed: true }), undefined);
});

test('E4 已归零或没有退出码：无需处理', () => {
  assert.equal(ownCleanupExitCode({ before: 0, after: 0, cleanupFailed: true }), undefined);
  assert.equal(ownCleanupExitCode({ before: 0, after: undefined, cleanupFailed: true }), undefined);
  assert.equal(ownCleanupExitCode(), undefined);
});
