// tests/proactive-interval.test.mjs —— 主动问候滚动 24 小时间隔（2026-12-16）
// 需求：按时间戳检测间隔：24h 内主动问候一次；好友未回复 24h 内不再问候；好友回复后由回复链路及时答复。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { proactiveIntervalGate, PROACTIVE_GREET_INTERVAL_HOURS } from '../service/proactive-context.mjs'

const NOW = Date.parse('2026-12-16T12:00:00Z')
const ago = (hours) => new Date(NOW - hours * 3_600_000).toISOString()

test('P1 默认间隔为 24 小时', () => {
  assert.equal(PROACTIVE_GREET_INTERVAL_HOURS, 24)
})

test('P2 上次主动问候未满 24 小时 → 本轮不重复问候（跨自然日也按时间戳）', () => {
  const blocked = proactiveIntervalGate({ lastSentAt: ago(23.9), lastSender: 'incoming', lastMessageAt: ago(1), now: NOW })
  assert.equal(blocked.ok, false)
  assert.equal(blocked.code, 'greeted-recently')
  const ok = proactiveIntervalGate({ lastSentAt: ago(24.1), lastSender: 'incoming', lastMessageAt: ago(30), now: NOW })
  assert.equal(ok.ok, true)
})

test('P3 最后一条是本人发出且好友未回复，24 小时内不再问候', () => {
  const blocked = proactiveIntervalGate({ lastSender: 'outgoing', lastMessageAt: ago(5), now: NOW })
  assert.equal(blocked.ok, false)
  assert.equal(blocked.code, 'awaiting-reply')
  const ok = proactiveIntervalGate({ lastSender: 'outgoing', lastMessageAt: ago(24.1), now: NOW })
  assert.equal(ok.ok, true)
})

test('P4 好友回复（最后一条 incoming）不挡下一次问候的资格判断，交给正常回复链路', () => {
  const ok = proactiveIntervalGate({ lastSender: 'incoming', lastMessageAt: ago(0.1), now: NOW })
  assert.equal(ok.ok, true)
})

test('P5 没有上次问候记录 / 时间不可信时不误拦', () => {
  assert.equal(proactiveIntervalGate({ now: NOW }).ok, true)
  assert.equal(proactiveIntervalGate({ lastSentAt: 'not-a-date', now: NOW }).ok, true)
})

test('P6 源码级回归位：问候必须接入滚动间隔，且主动问候在无未读提前返回时也会执行', () => {
  const source = readFileSync(path.join(import.meta.dirname, '..', 'chat-service.mjs'), 'utf8')
  assert.match(source, /proactiveIntervalGate\(\{ lastSentAt: record\?\.lastSentAt/, '按上次实际问候时间判断 24h')
  assert.match(source, /proactiveIntervalGate\(\{ lastSender: last\.sender, lastMessageAt: lastAt/, '好友未回复 24h 内不重复问候')
  assert.match(source, /async runPollHousekeeping\(signal\)/, '后台任务统一入口')
  assert.match(source, /finally \{ await this\.runPollHousekeeping\(signal\); \}/, 'poll 提前 return 也执行问候检查')
  assert.match(source, /async runProactiveChat\(signal\)/, '主动问候存在')
})
