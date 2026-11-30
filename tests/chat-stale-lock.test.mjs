// ============================================================
// 回复服务：僵死的 chat-loop.lock 不能被当成「正在启动」
//
// 现场：11-29 22:11 的锁写着 status:'starting'、pid 44756，进程早已不在。
// ChatService.state() 只看状态字符串，于是回 starting:true；
// FriendInteractions.apply() 的 active() 见到 starting 就当成服务已在运行，
// 再也不调用 start()，那把锁也就永远没人清理——整整一天没有一条私信事件。
//
// 这里用真实的 ChatService.prototype.worker() 配临时锁文件，钉住「死进程=不算启动」。
// ============================================================
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const { ChatService, chatStarting } = await import('../chat-service.mjs');

// worker() 只依赖 lockFile 与 runId，够用即可，不构造完整的回复服务。
function withLock(t, lock) {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-chat-lock-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const lockFile = path.join(dir, 'chat-loop.lock');
  if (lock) writeFileSync(lockFile, JSON.stringify(lock));
  const fake = Object.create(ChatService.prototype);
  Object.assign(fake, { lockFile, runId: null });
  return ChatService.prototype.worker.call(fake);
}

test('S1 死进程留下的 starting 锁不算正在启动', t => {
  const worker = withLock(t, { pid: 999999, runId: 'dead-run', heartbeatAt: '2026-11-29T14:11:13.419Z', status: 'starting' });
  assert.equal(worker.alive, false);
  assert.equal(chatStarting(null, worker), false);
});

test('S2 活着的进程持 starting 锁时照旧算正在启动', t => {
  const worker = withLock(t, { pid: process.pid, runId: 'live-run', heartbeatAt: new Date().toISOString(), status: 'starting' });
  assert.equal(worker.alive, true);
  assert.equal(chatStarting(null, worker), true, '不能把另一个入口真正的启动误判成空闲');
});

test('S3 本实例的启动中（this.starting）始终算启动，与锁无关', () => {
  assert.equal(chatStarting({}, null), true);
  assert.equal(chatStarting({}, { alive: false, status: 'starting' }), true);
});

test('S4 死进程的 running/stopping 锁同样不算运行或启动', t => {
  for (const status of ['running', 'stopping', 'starting']) {
    const worker = withLock(t, { pid: 999999, runId: 'dead-run', heartbeatAt: '2026-11-29T14:11:13.419Z', status });
    assert.equal(worker.alive, false, `${status}: 死进程不该被视为存活`);
    assert.equal(chatStarting(null, worker), false, `${status}: 死进程不该被视为正在启动`);
  }
});

test('S5 没有锁文件时两项都是假', t => {
  const worker = withLock(t, null);
  assert.equal(worker, null);
  assert.equal(chatStarting(null, worker), false);
});
