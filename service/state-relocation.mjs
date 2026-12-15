// service/state-relocation.mjs —— 把运行状态从插件安装目录迁到稳定数据目录
//
// 背景（2026-12-15 审计）：state/（水位、许可名单、发送收据、暂停状态、43MB 日志）原来和插件代码
// 放在一起，升级/重装插件（覆盖目录）就会丢，等于丢水位、丢收据，重启后可能重复触达旧消息。
//
// 迁移口径：
//   - 目标固定为 ~/.dsh/douyin-browser/state（与 cli-profile、control、memory 同级），
//     路径写进 runtime-location.json（runtime-paths.mjs 已经认这个文件）。
//   - 原子：先完整复制到同级临时目录，逐文件核对大小 + 关键文件哈希，再次改名到目标目录，
//     最后才原子写位置记录；任何一步失败都回滚临时目录，旧 state 原样保留，不动位置记录。
//   - 幂等：位置记录已经指向有效 stateDir 就什么都不做；目标已存在且非空（无迁移标记）时
//     拒绝覆盖（返回 target-exists），交人工处理。
//   - 旧目录保留不删，回滚只需删掉 runtime-location.json（或 CLI 的 --rollback）。
//   - 运行中进程持的是旧目录内存镜像：所以迁移只在插件启动早期自动执行，不在运行期间切换路径。

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';

export const RELOCATION_MARKER = '.relocated.json';
export const RELOCATION_VERSION = 1;
export const KEY_FILES = Object.freeze(['chat-watermarks.json', 'chat-policy.json', 'outbound-receipts.json', 'share-ledger.json', 'comments-ledger.json', 'proactive-chat-state.json']);

const PLUGIN_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

const sha256 = (file) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

export function defaultTargetStateDir({ home = homedir() } = {}) {
  return path.join(home, '.dsh', 'douyin-browser', 'state');
}

export function locationFileOf({ home = homedir(), env = process.env } = {}) {
  return env.DOUYIN_RUNTIME_LOCATION_FILE || path.join(home, '.dsh', 'douyin-browser', 'runtime-location.json');
}

export function legacyStateDirOf({ env = process.env, sourceRoot = PLUGIN_ROOT } = {}) {
  return path.resolve(env.DOUYIN_STATE_DIR || path.join(sourceRoot, 'state'));
}

export function readLocation(file) {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value) || value.version !== 1) return null;
    if (typeof value.stateDir !== 'string' || !path.isAbsolute(value.stateDir)) return null;
    return value;
  } catch { return null; }
}

function writeLocationAtomic(file, patch) {
  const previous = (() => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return {}; } })();
  const merged = { ...(previous && typeof previous === 'object' && !Array.isArray(previous) ? previous : {}), ...patch, version: 1 };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(merged, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    fs.renameSync(temporary, file);
  } finally {
    try { fs.unlinkSync(temporary); } catch { /* 已改名或未创建 */ }
  }
  return merged;
}

function listRelative(dir, prefix = '') {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...listRelative(path.join(dir, entry.name), rel));
    else if (entry.isFile()) out.push(rel);
  }
  return out;
}

function verifyCopy(source, staging) {
  const before = listRelative(source).filter((rel) => rel !== RELOCATION_MARKER).sort();
  const after = listRelative(staging).filter((rel) => rel !== RELOCATION_MARKER).sort();
  if (before.length !== after.length) throw new Error(`迁移文件数不一致：源 ${before.length}，目标 ${after.length}。`);
  for (let index = 0; index < before.length; index += 1) {
    if (before[index] !== after[index]) throw new Error(`迁移文件列表不一致：${before[index]} ≠ ${after[index]}。`);
    const left = fs.statSync(path.join(source, before[index])).size;
    const right = fs.statSync(path.join(staging, after[index])).size;
    if (left !== right) throw new Error(`迁移文件大小不一致：${before[index]}（${left} ≠ ${right}）。`);
  }
  for (const name of KEY_FILES) {
    const from = path.join(source, name), to = path.join(staging, name);
    if (!fs.existsSync(from)) continue;
    if (!fs.existsSync(to) || sha256(from) !== sha256(to)) throw new Error(`迁移关键文件校验失败：${name}。`);
  }
  return before.length;
}

export function migrateState({ legacy, target, locationFile, now = Date.now() } = {}) {
  legacy = path.resolve(legacy); target = path.resolve(target);
  if (legacy === target) return { status: 'same-dir', stateDir: legacy };
  if (!fs.existsSync(legacy) || !fs.statSync(legacy).isDirectory()) return { status: 'no-legacy', stateDir: legacy };
  if (fs.existsSync(target)) {
    const entries = fs.readdirSync(target);
    if (entries.length && !fs.existsSync(path.join(target, RELOCATION_MARKER))) return { status: 'target-exists', target, stateDir: legacy };
  }
  const staging = `${target}.assembling-${process.pid}-${now}`;
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.rmSync(staging, { recursive: true, force: true });
    fs.cpSync(legacy, staging, { recursive: true, preserveTimestamps: true, force: false, errorOnExist: false });
    const files = verifyCopy(legacy, staging);
    fs.writeFileSync(path.join(staging, RELOCATION_MARKER), `${JSON.stringify({ version: 1, from: legacy, at: new Date(now).toISOString(), files }, null, 2)}\n`, 'utf8');
    if (fs.existsSync(target)) fs.rmSync(target, { recursive: true, force: true });
    fs.renameSync(staging, target);
    let location = null;
    try { if (locationFile) location = writeLocationAtomic(locationFile, { stateDir: target, migratedFrom: legacy, migratedAt: new Date(now).toISOString() }); }
    catch (error) {
      // 位置记录写不进：把新目录删掉，保持"旧目录仍是现役"，不留半截状态。
      try { fs.rmSync(target, { recursive: true, force: true }); } catch { /* 下次启动会因目标非空拒绝覆盖 */ }
      throw error;
    }
    return { status: 'migrated', stateDir: target, from: legacy, files, location };
  } catch (error) {
    try { fs.rmSync(staging, { recursive: true, force: true }); } catch { /* 清理失败不掩盖原错误 */ }
    return { status: 'failed', stateDir: legacy, error: error?.message || String(error) };
  }
}

// 插件启动早期调用：只在尚未配置位置记录、且旧目录存在时执行一次原子迁移。
export function ensureRelocatedState({ home = homedir(), env = process.env, sourceRoot = PLUGIN_ROOT, now = Date.now() } = {}) {
  const locationFile = locationFileOf({ home, env });
  const configured = readLocation(locationFile);
  if (configured) return { status: 'already-configured', stateDir: configured.stateDir };
  if (env.DOUYIN_STATE_DIR) return { status: 'env-override', stateDir: path.resolve(env.DOUYIN_STATE_DIR) };
  const legacy = legacyStateDirOf({ env, sourceRoot });
  const target = defaultTargetStateDir({ home });
  return migrateState({ legacy, target, locationFile, now });
}
