// tests/state-relocation.test.mjs —— 运行状态迁出插件安装目录（2026-12-15 审计 P0）
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  RELOCATION_MARKER, KEY_FILES, migrateState, ensureRelocatedState, readLocation, defaultTargetStateDir,
} from '../service/state-relocation.mjs';
import { resolveRuntimePaths } from '../runtime-paths.mjs';

const tmp = (prefix = 'state-relocation-') => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
function makeLegacy(root) {
  const legacy = path.join(root, 'plugin', 'state');
  fs.mkdirSync(path.join(legacy, 'usage'), { recursive: true });
  fs.writeFileSync(path.join(legacy, 'chat-watermarks.json'), JSON.stringify({ version: 1, contacts: { 'conv:aaa': { watermark: 'msg:100' } } }));
  fs.writeFileSync(path.join(legacy, 'chat-policy.json'), JSON.stringify({ version: 1, enabled: true, allowlist: [{ id: 'conv:aaa' }] }));
  fs.writeFileSync(path.join(legacy, 'outbound-receipts.json'), JSON.stringify({ version: 1, receipts: [{ id: 'r1', messageId: 'm1' }] }));
  fs.writeFileSync(path.join(legacy, 'chat-events.jsonl'), `${JSON.stringify({ at: '2026-12-15T12:00:00.000Z', day: '2026-12-15', type: 'reply.sent' })}\n`);
  fs.writeFileSync(path.join(legacy, 'usage', '2026-12-15.jsonl'), '{"kind":"watch"}\n');
  return legacy;
}

test('R1 迁移是原子的：文件完整复制、关键文件哈希一致、写位置记录、旧目录保留', () => {
  const root = tmp();
  const legacy = makeLegacy(root);
  const target = path.join(root, 'data', 'state');
  const locationFile = path.join(root, 'data', 'runtime-location.json');
  const result = migrateState({ legacy, target, locationFile, now: Date.parse('2026-12-15T13:00:00Z') });
  assert.equal(result.status, 'migrated');
  assert.equal(result.stateDir, target);
  assert.equal(result.files, 5);
  assert.equal(fs.existsSync(legacy), true, '旧状态必须保留');
  assert.equal(fs.existsSync(path.join(target, RELOCATION_MARKER)), true);
  for (const name of KEY_FILES) {
    if (!fs.existsSync(path.join(legacy, name))) continue;
    assert.deepEqual(fs.readFileSync(path.join(target, name)), fs.readFileSync(path.join(legacy, name)), `${name} 必须逐字节一致`);
  }
  assert.equal(readLocation(locationFile).stateDir, target);
  assert.equal(fs.readdirSync(path.join(root, 'data')).some(name => name.includes('.assembling-')), false, '临时目录不应残留');
});

test('R2 升级/重装后（旧目录被删）水位与发送收据仍在：位置记录指向稳定目录', () => {
  const home = tmp();
  const sourceRoot = path.join(home, 'plugin');
  const legacy = makeLegacy(home); // 放到 <root>/plugin/state
  const env = {};
  const first = ensureRelocatedState({ home, env, sourceRoot, now: Date.parse('2026-12-15T13:00:00Z') });
  assert.equal(first.status, 'migrated');
  assert.equal(first.stateDir, defaultTargetStateDir({ home }));
  // 模拟升级/重装覆盖插件目录：旧 state 与整个插件目录一起没了。
  fs.rmSync(sourceRoot, { recursive: true, force: true });
  fs.rmSync(legacy, { recursive: true, force: true });
  const second = ensureRelocatedState({ home, env, sourceRoot, now: Date.parse('2026-12-16T01:00:00Z') });
  assert.equal(second.status, 'already-configured');
  assert.equal(second.stateDir, first.stateDir);
  const paths = resolveRuntimePaths({ home, env });
  assert.equal(paths.stateDir, first.stateDir);
  const watermarks = JSON.parse(fs.readFileSync(path.join(paths.stateDir, 'chat-watermarks.json'), 'utf8'));
  const receipts = JSON.parse(fs.readFileSync(path.join(paths.stateDir, 'outbound-receipts.json'), 'utf8'));
  assert.equal(watermarks.contacts['conv:aaa'].watermark, 'msg:100');
  assert.equal(receipts.receipts[0].messageId, 'm1');
  assert.equal(fs.existsSync(path.join(paths.stateDir, 'chat-events.jsonl')), true);
});

test('R3 同一位置重复调用幂等：已配置就直接返回，不再复制', () => {
  const home = tmp();
  const sourceRoot = path.join(home, 'plugin');
  makeLegacy(home);
  const env = {};
  const first = ensureRelocatedState({ home, env, sourceRoot, now: Date.parse('2026-12-15T13:00:00Z') });
  const target = first.stateDir;
  fs.writeFileSync(path.join(target, 'chat-watermarks.json'), JSON.stringify({ version: 1, contacts: { 'conv:new': { watermark: 'msg:999' } } }));
  // 旧目录里再有改动也不应覆盖新状态。
  fs.writeFileSync(path.join(sourceRoot, 'state', 'chat-watermarks.json'), JSON.stringify({ version: 1, contacts: { stale: true } }));
  const second = ensureRelocatedState({ home, env, sourceRoot, now: Date.parse('2026-12-15T14:00:00Z') });
  assert.equal(second.status, 'already-configured');
  assert.equal(JSON.parse(fs.readFileSync(path.join(target, 'chat-watermarks.json'), 'utf8')).contacts['conv:new'].watermark, 'msg:999');
});

test('R4 目标目录已有非空数据且没有迁移标记：拒绝覆盖，交人工处理', () => {
  const root = tmp();
  const legacy = makeLegacy(root);
  const target = path.join(root, 'data', 'state');
  fs.mkdirSync(target, { recursive: true });
  fs.writeFileSync(path.join(target, 'chat-watermarks.json'), '{"mine":true}');
  const locationFile = path.join(root, 'data', 'runtime-location.json');
  const result = migrateState({ legacy, target, locationFile });
  assert.equal(result.status, 'target-exists');
  assert.equal(result.stateDir, legacy);
  assert.equal(fs.readFileSync(path.join(target, 'chat-watermarks.json'), 'utf8'), '{"mine":true}');
  assert.equal(fs.existsSync(locationFile), false);
});

test('R5 迁移失败时回滚：不留临时目录、不写位置记录、旧目录原样可用', () => {
  const root = tmp();
  const legacy = makeLegacy(root);
  const blocker = path.join(root, 'blocker');
  fs.writeFileSync(blocker, 'not a directory');
  const target = path.join(blocker, 'state'); // 父路径是文件，mkdir/cp 必然失败
  const locationFile = path.join(root, 'data', 'runtime-location.json');
  const result = migrateState({ legacy, target, locationFile });
  assert.equal(result.status, 'failed');
  assert.equal(result.stateDir, legacy);
  assert.ok(result.error);
  assert.equal(readLocation(locationFile), null);
  assert.equal(JSON.parse(fs.readFileSync(path.join(legacy, 'chat-watermarks.json'), 'utf8')).contacts['conv:aaa'].watermark, 'msg:100');
});

test('R6 位置记录写不进去时，新目录被撤回，旧状态仍为现役', () => {
  const root = tmp();
  const legacy = makeLegacy(root);
  const target = path.join(root, 'data', 'state');
  const locBlocker = path.join(root, 'loc-blocker');
  fs.writeFileSync(locBlocker, 'file');
  const locationFile = path.join(locBlocker, 'runtime-location.json'); // 目录是文件，写位置记录失败
  const result = migrateState({ legacy, target, locationFile });
  assert.equal(result.status, 'failed');
  assert.equal(fs.existsSync(target), false, '位置记录没写成时不能留下已切换的新目录');
  assert.equal(fs.existsSync(legacy), true);
});

test('R7 DOUYIN_STATE_DIR 显式覆盖时不做迁移', () => {
  const home = tmp();
  const sourceRoot = path.join(home, 'plugin');
  makeLegacy(home);
  const custom = path.join(home, 'custom-state');
  const result = ensureRelocatedState({ home, env: { DOUYIN_STATE_DIR: custom }, sourceRoot });
  assert.equal(result.status, 'env-override');
  assert.equal(result.stateDir, path.resolve(custom));
  assert.equal(fs.existsSync(defaultTargetStateDir({ home })), false);
});
