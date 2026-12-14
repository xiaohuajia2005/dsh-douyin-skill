// ============================================================
// 发送锁：pid 被复用后不能永久卡死
//
// 现场（12-14 20:24）：旧 DSH 进程拿锁后被强杀，pid 5660 十分钟后落到 WorkBuddy 上。
// processAlive 只看 kill(pid,0) 是否成功，于是锁永远"活着"，此后每条回复都被
// OUTBOUND_RECOVERY_REQUIRED 挡下并归档，13 分钟没能发出一条。
//
// 口径：锁龄超过租约即认定持有者不可能还在推进（被强杀 / 卡死 / pid 被复用），
// 允许接管；未超租约的存活持有者必须原样挡住，不能因为"看着像卡住"就抢。
// ============================================================
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const { OutboundCoordinator } = await import('../outbound-send.mjs');
const { acquireStateLock, lockExpired, DEFAULT_LEASE_MS } = await import('../service/state-lock.mjs');

function sandbox(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-outbound-lease-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** 把锁文件的时间改到 ageMs 毫秒之前，模拟"很久以前创建、一直没释放"。 */
function ageFile(file, ageMs) {
  const when = new Date(Date.now() - ageMs);
  utimesSync(file, when, when);
}

function plantLock(dir, owner, ageMs) {
  const file = path.join(dir, 'outbound-send.guard');
  writeFileSync(file, JSON.stringify(owner));
  ageFile(file, ageMs);
  return file;
}

test('L1 锁超租约且 pid 仍存活（pid 被复用）时接管，并记下 pid-reused-or-hung', async t => {
  const dir = sandbox(t);
  plantLock(dir, { pid: process.pid, token: 'ghost', source: 'dsh' }, DEFAULT_LEASE_MS + 60_000);
  const seen = [];
  const outbound = new OutboundCoordinator({ stateDir: dir, source: 'dsh', waitMs: 200, onReclaim: info => seen.push(info) });

  const release = await outbound.acquire();
  assert.equal(seen.length, 1, '接管必须留痕一次');
  assert.equal(seen[0].pidAlive, true, 'pid 存活是这次现场的关键特征');
  assert.equal(seen[0].reason, 'pid-reused-or-hung');
  assert.ok(seen[0].ageMs >= DEFAULT_LEASE_MS);

  const current = JSON.parse(readFileSync(path.join(dir, 'outbound-send.guard'), 'utf8'));
  assert.equal(current.pid, process.pid);
  assert.equal(current.token === 'ghost', false, '新锁必须换掉旧 token');
  assert.equal(typeof current.startedAt, 'number', '锁内要能看出持有者启动时间，便于下次核对');
  release();
  assert.equal(existsSync(path.join(dir, 'outbound-send.guard')), false, '释放后不应残留');
});

test('L2 锁未超租约且持有者存活时必须挡住，不许抢', async t => {
  const dir = sandbox(t);
  plantLock(dir, { pid: process.pid, token: 'busy', source: 'dsh' }, 1_000);
  let reclaimed = 0;
  const outbound = new OutboundCoordinator({ stateDir: dir, source: 'dsh', waitMs: 0, onReclaim: () => { reclaimed += 1; } });

  await assert.rejects(() => outbound.acquire(), error => error.code === 'OUTBOUND_BUSY');
  assert.equal(reclaimed, 0, '租约内不得接管');
  assert.equal(JSON.parse(readFileSync(path.join(dir, 'outbound-send.guard'), 'utf8')).token, 'busy');
});

test('L3 锁被接管后，原持有者释放自己的锁不应抛错', async t => {
  const dir = sandbox(t);
  const outbound = new OutboundCoordinator({ stateDir: dir, source: 'dsh', waitMs: 0 });
  const first = await outbound.acquire();
  ageFile(path.join(dir, 'outbound-send.guard'), DEFAULT_LEASE_MS + 60_000);

  const second = await outbound.acquire();
  assert.doesNotThrow(() => first(), '已被接管时应静默跳过，不能抛 ENOENT 盖掉真正的错误');
  second();
});

test('L4 控制锁同样按锁龄接管：pid 存活但锁太老也要放行', async t => {
  const dir = sandbox(t);
  const file = path.join(dir, 'friend-interactions-control.guard');
  writeFileSync(file, JSON.stringify({ pid: process.pid, token: 'ghost', createdAt: new Date().toISOString() }));
  ageFile(file, DEFAULT_LEASE_MS + 60_000);
  assert.equal(lockExpired(file), true);

  const lock = acquireStateLock(file, { busyMessage: 'busy' });
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).token === 'ghost', false);
  lock.release();
  assert.equal(existsSync(file), false);
});

test('L5 控制锁未超租约时照旧挡住', async t => {
  const dir = sandbox(t);
  const file = path.join(dir, 'fresh.guard');
  writeFileSync(file, JSON.stringify({ pid: process.pid, token: 'busy' }));
  assert.equal(lockExpired(file), false);
  assert.throws(() => acquireStateLock(file, { busyMessage: 'busy' }), error => error.code === 'STATE_LOCK_BUSY');
});

test('L6 租约参数非法时构造即拒绝', () => {
  for (const leaseMs of [0, -1, 999, 3_600_001, 1.5, '180000']) {
    assert.throws(() => new OutboundCoordinator({ leaseMs }), TypeError, `leaseMs=${String(leaseMs)} 应被拒绝`);
  }
  assert.equal(new OutboundCoordinator({ leaseMs: 1_000 }).leaseMs, 1_000);
});

test('L7 锁文件损坏时不被当成"过期"悄悄清掉', async t => {
  const dir = sandbox(t);
  const file = path.join(dir, 'outbound-send.guard');
  writeFileSync(file, 'not-json');
  ageFile(file, DEFAULT_LEASE_MS + 60_000);
  const outbound = new OutboundCoordinator({ stateDir: dir, source: 'dsh', waitMs: 0 });
  // 超租约可以清理（否则半截写入会永久卡死），但必须留痕，不能静默。
  const seen = [];
  outbound.onReclaim = info => seen.push(info);
  const release = await outbound.acquire();
  assert.equal(seen.length, 1);
  assert.equal(seen[0].pid, null, '读不出持有者时如实记 null');
  release();
});
