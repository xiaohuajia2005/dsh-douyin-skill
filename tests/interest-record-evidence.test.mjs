// ============================================================
// 兴趣记录证据格式与来源校验（2026-12-15 第三轮）
//
// 用与自动观看一致的真实路径（recordObservation 生成证据 → 受限通道 → updateAgentInterests）
// 钉住 douyin_interest_record 的入参形状：evidenceId 必须 video:<64位小写hex>，source 只能 api/dsh。
// 自动观看在 DSH 入口（source=dsh）落盘的兴趣必须一次成功，不能静默 INTEREST_RECORD_REJECTED。
// ============================================================
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PersonaMemory } from '../persona-memory.mjs';
import { APPROVAL_FILE, authorizeScopedWrite } from '../service/approval-tokens.mjs';

function setup(t) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'interest-evidence-'));
  const memoryDir = path.join(stateDir, 'memory');
  fs.mkdirSync(path.join(memoryDir, 'persona'), { recursive: true });
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const memory = new PersonaMemory({ memoryDir, clock: () => Date.parse('2026-12-15T12:00:00Z'), lockTimeoutMs: 500 });
  memory.initialize();
  const state = () => JSON.parse(fs.readFileSync(path.join(memoryDir, 'persona', 'state.json'), 'utf8'));
  return { stateDir, memoryDir, memory, state };
}

/** 与自动观看 douyin_observe 一致的页面状态：确实在播、无登录墙、无验证、无私信。 */
function observeAsWatch(memory, source = 'dsh') {
  const id = '7706175293211364618';
  const item = { id, url: `https://www.douyin.com/video/${id}`, title: '自动观看真实形状的作品', author: '作者', time: 3, duration: 10, paused: false, readyState: 4 };
  return memory.recordObservation({ url: item.url, loginRequired: false, verificationRequired: false, privateChatVisible: false, video: item }, { source, kind: 'dom' });
}

/** 镜像 core.mjs 的 douyin_interest_record 处理：先受限通道，再写 PersonaMemory。 */
function recordInterest(memory, { evidenceId, entrySource, topic, signal = 'neutral' }) {
  const source = entrySource === 'dsh' ? 'dsh' : 'api';
  const scoped = authorizeScopedWrite({ kind: 'interest-record', scope: { evidenceId, source } });
  if (!scoped.ok) return { ok: false, code: scoped.code, humanActionRequired: false, reason: scoped.reason };
  try {
    memory.updateAgentInterests({ evidenceId, topics: [{ topic, signal }], reflection: '自动观看证据复验' }, { source });
    return { ok: true, code: 'RECORDED' };
  } catch (error) {
    return { ok: false, code: 'INTEREST_RECORD_REJECTED', humanActionRequired: false, reason: String(error?.message || error).slice(0, 200) };
  }
}

test('E1 自动观看形状的 evidenceId 满足 video:64hex，DSH 入口一次写入成功', (t) => {
  const f = setup(t);
  const observed = observeAsWatch(f.memory, 'dsh');
  assert.match(observed.evidenceId, /^video:[a-f0-9]{64}$/);
  assert.equal(observed.evidenceId.length, 70);
  const gate = authorizeScopedWrite({ kind: 'interest-record', scope: { evidenceId: observed.evidenceId, source: 'dsh' } });
  assert.equal(gate.ok, true);

  const result = recordInterest(f.memory, { evidenceId: observed.evidenceId, entrySource: 'dsh', topic: '自动观看记录', signal: 'like' });
  assert.equal(result.ok, true, `不能拒绝自动观看落盘的兴趣：${JSON.stringify(result)}`);
  assert.equal(result.code, 'RECORDED');

  const state = f.state();
  const item = state.interests.find((entry) => entry.topic === '自动观看记录');
  assert.ok(item, '兴趣主题已写入 state.json');
  assert.equal(item.evidence.at(-1).evidenceId, observed.evidenceId);
  assert.equal(item.evidence.at(-1).source, 'dsh');
  assert.equal(fs.existsSync(path.join(f.stateDir, APPROVAL_FILE)), false, '受限写入不创建人工令牌文件');
});

test('E2 跨入口引用别人的观察会得到明确的 INTEREST_RECORD_REJECTED 原因（不静默）', (t) => {
  const f = setup(t);
  const observed = observeAsWatch(f.memory, 'dsh');
  const result = recordInterest(f.memory, { evidenceId: observed.evidenceId, entrySource: 'api', topic: '跨入口主题', signal: 'neutral' });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'INTEREST_RECORD_REJECTED');
  assert.equal(result.humanActionRequired, false);
  assert.match(result.reason, /该入口实际记录/);
  assert.equal(f.state().interests.some((entry) => entry.topic === '跨入口主题'), false, '拒绝时不写入');
});

test('E3 传纯数字作品ID或错误前缀时走 SCOPE 校验，不落到 INTEREST_RECORD_REJECTED', (t) => {
  const f = setup(t);
  for (const evidenceId of ['7706175293211364618', 'video:short', '', 'VIDEO:' + 'a'.repeat(64)]) {
    const result = recordInterest(f.memory, { evidenceId, entrySource: 'dsh', topic: '错误编号' });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'SCOPED_WRITE_SCOPE', `${evidenceId || '(空)'} 应在受限通道就被拦住`);
  }
});

test('E4 自动观看直写路径与工具路径同口径：来源不匹配时抛错而不是假装成功', (t) => {
  const f = setup(t);
  const observed = observeAsWatch(f.memory, 'dsh');
  assert.throws(
    () => f.memory.updateAgentInterests({ evidenceId: observed.evidenceId, topics: [{ topic: '直写跨来源', signal: 'neutral' }], reflection: '来源不符' }, { source: 'api' }),
    /该入口实际记录/,
  );
  f.memory.updateAgentInterests({ evidenceId: observed.evidenceId, topics: [{ topic: '直写同来源', signal: 'neutral' }], reflection: '来源一致' }, { source: 'dsh' });
  assert.equal(f.state().interests.some((entry) => entry.topic === '直写同来源'), true);
});
