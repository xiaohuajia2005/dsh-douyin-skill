import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ChatService } from '../chat-service.mjs';
import { resetStartupStatus, startupStatus, beginRun } from '../service/run-marker.mjs';

// 只验"摘要怎么写进事件、怎么回填自检"这一段接线：
// begin() 的完整流程要真浏览器，那部分由真机验证覆盖（见 CHANGELOG）。
function stubService(contacts) {
  const events = [];
  return {
    events,
    self: {
      watermarks: { contacts },
      log: (type, value = {}) => events.push({ type, ...value }),
    },
  };
}

test('W1 重扫摘要写一条事件，并回填自检用的启动状态', () => {
  resetStartupStatus();
  const { events, self } = stubService({ a: { status: 'delivery-uncertain' }, b: { status: 'ready' } });
  const summary = ChatService.prototype.reportStartupRescan.call(self, { contacts: 3, findings: 2, failed: 0, items: [{ recipientId: 'a', total: 2, items: [] }] });
  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'startup.rescan');
  assert.equal(events[0].kind, 'unclean-exit');
  assert.equal(events[0].contacts, 3);
  assert.equal(events[0].findings, 2);
  assert.equal(events[0].uncertain, 1, 'delivery-uncertain 的水位会被数进"发送未确认"');
  assert.match(events[0].message, /发现 2 条未回复的入站消息/);
  assert.match(events[0].message, /不会自动补发|未自动补发/);
  assert.deepEqual(events[0].items, [{ recipientId: 'a', total: 2, items: [] }]);
  assert.equal(summary.findings, 2);
  assert.equal(startupStatus().rescan.findings, 2, '自检报告读的是同一份摘要');
});

test('W2 没发现漏消息时也要留下"扫过但没漏"的记录', () => {
  resetStartupStatus();
  const { events, self } = stubService({ a: { status: 'ready' } });
  ChatService.prototype.reportStartupRescan.call(self, { contacts: 2, findings: 0 });
  assert.match(events[0].message, /未发现漏掉的入站消息/);
  assert.equal(events[0].uncertain, 0);
});

test('W3 条目最多留 8 条，避免一条事件把整页私信写进日志', () => {
  resetStartupStatus();
  const { events, self } = stubService({});
  const items = Array.from({ length: 12 }, (_, index) => ({ recipientId: `c${index}`, total: 1, items: [] }));
  ChatService.prototype.reportStartupRescan.call(self, { contacts: 12, findings: 12, items });
  assert.equal(events[0].items.length, 8);
  assert.equal(events[0].findings, 12, '总数照实记，只是明细截断');
});

test('W4 强杀判定没发生时不会自我触发重扫', () => {
  resetStartupStatus();
  // 每个用例一个独立临时目录：固定文件名的"上次标记"会跨次运行串味。
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-wiring-'));
  try {
    const status = beginRun({ file: path.join(dir, 'run-marker.json'), pid: process.pid });
    assert.equal(status.unclean, false);
    assert.equal(status.rescanPending, false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// begin() 要真浏览器才能跑完整，这里只钉住"失败分支不许把请求吞掉"这条接线。
test('W5 启动失败（浏览器没开）时要把重扫请求还回去', () => {
  const source = fs.readFileSync(new URL('../chat-service.mjs', import.meta.url), 'utf8');
  const start = source.indexOf('const rescan = takeRescanRequest();');
  assert.ok(start > 0, 'begin() 仍然在启动时取重扫请求');
  const catchAt = source.indexOf("this.log(deferred ? 'service.deferred' : 'service.start_failed'");
  assert.ok(catchAt > start);
  const restoreAt = source.indexOf('if (rescan && !rescanHandled)', catchAt - 2000);
  assert.ok(restoreAt > 0 && restoreAt < catchAt, '还回去的动作要在失败分支里，且在写日志之前');
  const block = source.slice(restoreAt, catchAt);
  assert.match(block, /restoreRescanRequest\(\)/, '还回去要真的调用');
  assert.ok(!block.includes('rescanHandled = true;'), '失败分支里不能把请求当成已处理');
  assert.ok(restoreAt > source.indexOf('rescanHandled = true;'), '还回去只针对"取了但没走完"');
});

// 暂停状态不该被"浏览器没开"抹平成 ready —— 那会让误停看起来像自愈了。
test('W6 浏览器不可用时不把暂停/待核对的会话改成 ready', () => {
  const source = fs.readFileSync(new URL('../chat-service.mjs', import.meta.url), 'utf8');
  const at = source.indexOf("if (error.code === 'BROWSER_NOT_RUNNING') {");
  assert.ok(at > 0);
  const block = source.slice(at, at + 600);
  assert.match(block, /mark\.identityReviewRequired === true \|\| mark\.accountActionRequired === true/, '暂停原因要先看再改状态');
  const gone = source.indexOf("if (error.code === 'BROWSER_GONE') {");
  assert.ok(gone > 0);
  assert.match(source.slice(gone, gone + 700), /const keep = mark\.identityReviewRequired === true/, 'BROWSER_GONE 同一口径');
});
