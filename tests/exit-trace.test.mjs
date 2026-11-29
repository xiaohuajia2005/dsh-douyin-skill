import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import {
  normalizeExitCode, formatTraceLine, staleExitCode,
  createExitTrace, installExitTrace, EXIT_TRACE_MAX_BYTES,
} from '../service/exit-trace.mjs';

// 每个用例一个独立临时目录，放在系统临时区而不是仓库里：
// 仓库根下的临时文件会被 privacy-guard 扫到（曾因 tmp-state.json 带 token 挂过一次）。
function tempFile(name = 'shutdown-trace.log') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-exit-trace-'));
  return { dir, file: path.join(dir, name), cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

// 假的 process：只要 once/removeListener 和 exitCode，不碰真实进程。
function fakeProcess() {
  const proc = new EventEmitter();
  proc.exitCode = undefined;
  return proc;
}

const clock = () => '2026-11-24T03:39:55.946Z';

test('E1 normalizeExitCode 只认整数和纯数字字符串', () => {
  assert.equal(normalizeExitCode(0), 0);
  assert.equal(normalizeExitCode(1), 1);
  assert.equal(normalizeExitCode('2'), 2);
  assert.equal(normalizeExitCode(undefined), undefined);
  assert.equal(normalizeExitCode(null), undefined);
  assert.equal(normalizeExitCode(''), undefined);
  assert.equal(normalizeExitCode('abc'), undefined);
  assert.equal(normalizeExitCode(1.5), undefined);
  assert.equal(normalizeExitCode(-1), -1, '负数也是合法退出码，别当无效值吞掉');
});

test('E2 formatTraceLine 按固定顺序拼字段，缺省项直接省略', () => {
  assert.equal(
    formatTraceLine({ at: 'T', phase: 'teardown.start', exitCode: 0, code: 1 }),
    'T teardown.start exitCode=0 code=1',
  );
  assert.equal(formatTraceLine({ at: 'T', phase: 'teardown.done' }), 'T teardown.done');
  assert.equal(formatTraceLine({}), '- -');
});

test('E3 detail 里的换行与多余空白被折成一行，超长截断', () => {
  const line = formatTraceLine({ at: 'T', phase: 'p', detail: '第一行\n  第二行\t第三行' });
  assert.equal(line, 'T p 第一行 第二行 第三行');
  const long = formatTraceLine({ at: 'T', phase: 'p', detail: 'x'.repeat(500) });
  assert.equal(long.length, 'T p '.length + 300, 'detail 最多留 300 字符，避免一行撑爆日志');
});

test('E4 staleExitCode 只对非零值报警，0 与无效值都算干净', () => {
  assert.equal(staleExitCode(0), undefined);
  assert.equal(staleExitCode(undefined), undefined);
  assert.equal(staleExitCode(null), undefined);
  assert.equal(staleExitCode(1), 1);
  assert.equal(staleExitCode('3'), 3);
});

test('E5 createExitTrace 追加写入，多行不互相覆盖', () => {
  const { file, cleanup } = tempFile();
  try {
    const trace = createExitTrace({ file, clock });
    trace.write({ phase: 'teardown.start', exitCode: 0 });
    trace.write({ phase: 'teardown.done', exitCode: 0, detail: 'ok' });
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
    assert.equal(lines.length, 2);
    assert.match(lines[0], /^2026-11-24T03:39:55\.946Z teardown\.start exitCode=0$/);
    assert.match(lines[1], /teardown\.done exitCode=0 ok$/);
  } finally { cleanup(); }
});

test('E6 写不进去也不能抛：目录不存在时静默放弃', () => {
  const trace = createExitTrace({ file: path.join(os.tmpdir(), 'dsh-no-such-dir-xyz', 'a.log') });
  assert.doesNotThrow(() => trace.write({ phase: 'x' }));
});

test('E7 文件超过上限时整份重写，不会无限增长', () => {
  const { file, cleanup } = tempFile();
  try {
    fs.writeFileSync(file, 'x'.repeat(EXIT_TRACE_MAX_BYTES + 10), 'utf8');
    createExitTrace({ file, clock }).write({ phase: 'process.exit', code: 1 });
    const text = fs.readFileSync(file, 'utf8');
    assert.ok(text.length < 200, `截断后应只剩一行，实际 ${text.length} 字节`);
    assert.match(text, /process\.exit code=1$/m);
  } finally { cleanup(); }
});

test('E8 installExitTrace 挂在假 process 上：exit 时同时记 code 与当时的 exitCode', () => {
  const { file, cleanup } = tempFile();
  try {
    const proc = fakeProcess();
    proc.exitCode = 0;
    installExitTrace({ file, proc, clock });
    proc.emit('exit', 1);
    const line = fs.readFileSync(file, 'utf8').trim();
    // code=1 而 exitCode=0：说明是 process.exit(1) 直接给的，不是变量被改过。
    assert.equal(line, '2026-11-24T03:39:55.946Z process.exit exitCode=0 code=1');
  } finally { cleanup(); }
});

test('E9 installExitTrace 幂等：重复安装返回同一 handle，只挂一个监听', () => {
  const { file, cleanup } = tempFile();
  try {
    const proc = fakeProcess();
    const first = installExitTrace({ file, proc, clock });
    const second = installExitTrace({ file, proc, clock });
    assert.equal(first, second, '插件重载再 apply 时应复用同一份轨迹');
    assert.equal(proc.listenerCount('exit'), 1, '不能因为重载就多挂一条 exit 监听');
    proc.emit('exit', 0);
    assert.equal(fs.readFileSync(file, 'utf8').trim().split('\n').length, 1);
  } finally { cleanup(); }
});

test('E10 uninstall 之后不再写，也不会把监听留在进程上', () => {
  const { file, cleanup } = tempFile();
  try {
    const proc = fakeProcess();
    const handle = installExitTrace({ file, proc, clock });
    handle.uninstall();
    assert.equal(proc.listenerCount('exit'), 0);
    proc.emit('exit', 1);
    assert.equal(fs.existsSync(file), false, '卸载后不该再落任何轨迹');
  } finally { cleanup(); }
});

test('E11 没有文件路径时直接报错，避免静默丢证据', () => {
  assert.throws(() => createExitTrace({}), /文件路径/);
});
