// tests/poll-throttle.test.mjs —— 每轮最多读几个会话（2026-11-28）
//
// 现场：一次 poll 连读 4 个会话 → 聊天窗口锁被独占 36 秒，100 秒采样里 72% 被占，
// 用户点什么都在排队。所以把"这一轮读哪几个"抽成纯函数并锁死语义。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { limitReadsPerPoll, MAX_READS_PER_POLL } from '../service/poll-throttle.mjs'

const contact = (n) => ({ id: `conv:${String(n).padStart(64, '0')}`, name: `好友${n}` })
const FOUR = [contact(1), contact(2), contact(3), contact(4)]
const idsOf = (result) => [...result.ids].map((id) => Number(id.slice(-2)))

test('T1 每轮最多读 MAX_READS_PER_POLL 个', () => {
  const out = limitReadsPerPoll({ prioritized: FOUR, toRead: new Set(FOUR.map((c) => c.id)), cursor: 0 })
  assert.equal(out.ids.size, MAX_READS_PER_POLL)
  assert.deepEqual(idsOf(out), [1, 2])
})

test('T2 下一轮从上次读到的下一个开始，后两个不会被饿死', () => {
  const all = new Set(FOUR.map((c) => c.id))
  const first = limitReadsPerPoll({ prioritized: FOUR, toRead: all, cursor: 0 })
  const second = limitReadsPerPoll({ prioritized: FOUR, toRead: all, cursor: first.cursor })
  assert.deepEqual(idsOf(second), [3, 4])
  const third = limitReadsPerPoll({ prioritized: FOUR, toRead: all, cursor: second.cursor })
  assert.deepEqual(idsOf(third), [1, 2], '游标回绕后重新从头开始')
})

test('T3 只有 1 个可读时只读 1 个，游标照常推进', () => {
  const only = new Set([FOUR[2].id])
  const out = limitReadsPerPoll({ prioritized: FOUR, toRead: only, cursor: 0 })
  assert.deepEqual(idsOf(out), [3])
  assert.equal(out.cursor, 3)
})

test('T4 可读集合为空时返回空集，调用方不拿锁', () => {
  const out = limitReadsPerPoll({ prioritized: FOUR, toRead: new Set(), cursor: 2 })
  assert.equal(out.ids.size, 0)
  assert.equal(out.cursor, 2, '空轮不该把游标推走')
})

test('T5 优先级排在前面的会话先被读到（轮转不越过它们）', () => {
  // poll 里先把 incomingPriority 的会话排到前面，所以"前两个"就是有消息的那两个。
  const reordered = [FOUR[2], FOUR[0], FOUR[1], FOUR[3]]
  const out = limitReadsPerPoll({ prioritized: reordered, toRead: new Set(reordered.map((c) => c.id)), cursor: 0 })
  assert.deepEqual(idsOf(out), [3, 1])
})

test('T6 游标按实际读到的最后一个推进，跳过被过滤掉的会话', () => {
  // 只有 1、3 可读：读 1 和 3，游标应停在 3 之后（即 4），而不是 1 之后。
  const out = limitReadsPerPoll({ prioritized: FOUR, toRead: new Set([FOUR[0].id, FOUR[2].id]), cursor: 0 })
  assert.deepEqual(idsOf(out), [1, 3])
  assert.equal(out.cursor, 3)
})

test('T7 联系人数量少于上限时读全部；游标越界自动回绕', () => {
  const two = [contact(7), contact(8)]
  const out = limitReadsPerPoll({ prioritized: two, toRead: new Set(two.map((c) => c.id)), cursor: 4 })
  assert.deepEqual(idsOf(out), [7, 8], '4 % 2 = 0，从头读两个')
  assert.equal(out.cursor, 0, '两个都读完了，游标回到开头')
})

test('T8 非法参数按契约报错或返回空集', () => {
  assert.throws(() => limitReadsPerPoll({ prioritized: FOUR, toRead: new Set([FOUR[0].id]), max: 0 }), TypeError)
  assert.deepEqual(limitReadsPerPoll({ prioritized: [], toRead: new Set() }).ids.size, 0)
  assert.deepEqual(limitReadsPerPoll({ prioritized: FOUR, toRead: [] }).ids.size, 0, '不是 Set 时按空处理')
})

test('T9 源码级回归位：poll 必须走限流，不能退回"一轮读全部"', () => {
  const source = readFileSync(path.join(import.meta.dirname, '..', 'chat-service.mjs'), 'utf8')
  const at = source.indexOf('limitReadsPerPoll({ prioritized, toRead')
  assert.ok(at > 0, 'poll 里要调用 limitReadsPerPoll')
  const block = source.slice(at - 700, at + 260)
  assert.match(block, /this\.pollCursor\s*=/, '游标要落到实例上，跨轮生效')
  assert.match(block, /if \(!limited\.ids\.size\) return;/, '空轮直接结束，不去抢聊天窗口锁')
})

// 切会话的等待同样是锁占用的大头：窄窗口下会话层盖住列表，直接点行会白等 5 秒超时。
// 这里锁死"先返回列表再点"的顺序，避免以后又被改回去。
test('T10 源码级回归位：select 点列表行之前必须先返回列表', () => {
  const source = readFileSync(path.join(import.meta.dirname, '..', 'chat-browser.mjs'), 'utf8')
  const at = source.indexOf('if (refresh || !matches(current)) {')
  assert.ok(at > 0)
  const block = source.slice(at, at + 700)
  const back = block.indexOf('await this.returnToConversationList(page);')
  const click = block.indexOf('await row.click(')
  assert.ok(back > 0, '先返回列表')
  assert.ok(click > back, '返回必须在点击之前')
})
