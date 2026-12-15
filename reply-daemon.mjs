// reply-daemon.mjs —— 回复轮询的常驻守护（2026-12-15 第四轮）
//
// 与「好友互动」拆开：
//   - 本守护只在 automation-switches.reply=true 且 chat-policy.json enabled=true
//     （并已有允许名单）时自动恢复私信回复轮询；不要求 friend-interactions-policy。
//   - 重启后由插件 apply() 直接启动，按本机配置自动恢复，不消耗任何人工确认令牌。
//   - 模型调用 douyin_chat_start 工具仍必须人工令牌（在 core.mjs 里单独把关）。

import fs from 'node:fs';
import path from 'node:path';
import { resolveRuntimePaths } from './runtime-paths.mjs';
import { readReplyGate } from './service/reply-gate.mjs';

const active = value => Boolean(value?.running || value?.starting || value?.busy || value?.worker?.alive);
const explain = error => String(error?.message || '回复服务暂未就绪，请查看自检。').replace(/\bBearer\s+[^\s,;"']+/gi, 'Bearer [凭据已隐藏]').replace(/\bsk-[A-Za-z0-9_-]+/g, '[凭据已隐藏]').slice(0, 600);

export class ReplyDaemon {
  constructor({ stateDir = resolveRuntimePaths().stateDir, getChat, modelReady = () => false, startChat = (chat, { signal }) => chat.start({ schedule: true, signal }), prepareChat = null, intervalMs = 3000 } = {}) {
    if (typeof stateDir !== 'string' || !path.isAbsolute(stateDir) || typeof getChat !== 'function' || typeof modelReady !== 'function' || typeof startChat !== 'function' || (prepareChat !== null && typeof prepareChat !== 'function') || !Number.isSafeInteger(intervalMs) || intervalMs < 10) throw new TypeError('回复守护需要本机状态目录、现有服务及有效检查间隔。');
    Object.assign(this, { stateDir, getChat, modelReady, startChat, prepareChat, intervalMs });
    this.settingsGuard = path.join(stateDir, 'friend-interactions-settings.guard');
    this.timer = null; this.closed = false; this.inflight = null; this.rerun = false;
    this.startAbort = null; this.prepareJob = null;
    this.status = 'idle'; this.lastError = ''; this.lastErrorCode = ''; this.waitReason = ''; this.nextRetryAt = null; this.deferUntil = 0; this.lastCheckedAt = null;
  }
  clearWait() { this.waitReason = ''; this.lastErrorCode = ''; this.nextRetryAt = null; }
  waitFor(error) {
    const code = error?.code || 'CHAT_START_FAILED', reason = explain(error), now = Date.now(), next = Number.isSafeInteger(error?.retryAt) && error.retryAt > now && error.retryAt <= now + 600_000 ? error.retryAt : now + 60_000;
    this.status = 'waiting'; this.waitReason = reason; this.lastErrorCode = code;
    this.nextRetryAt = new Date(next).toISOString(); this.deferUntil = next;
  }
  state() {
    return {
      protocol: 'reply-daemon-v1', status: this.closed ? 'closed' : this.status,
      lastError: this.lastError, waitReason: this.waitReason, lastErrorCode: this.lastErrorCode,
      nextRetryAt: this.nextRetryAt, lastCheckedAt: this.lastCheckedAt,
      checking: Boolean(this.inflight), preparing: Boolean(this.prepareJob),
    };
  }
  start() {
    if (this.closed) return Promise.resolve(this.state());
    if (!this.timer) { this.timer = setInterval(() => { if (Date.now() >= this.deferUntil) void this.reconcile(); }, this.intervalMs); this.timer.unref?.(); }
    return this.reconcile();
  }
  reconcile() {
    if (this.closed) return Promise.resolve(this.state());
    this.rerun = true;
    if (this.inflight) return this.inflight.then(() => this.state());
    this.inflight = (async () => {
      while (this.rerun && !this.closed) {
        this.rerun = false;
        try { await this.apply(); } catch (error) { this.lastError = explain(error); this.status = 'blocked'; }
        this.lastCheckedAt = new Date().toISOString();
      }
    })().finally(() => { this.inflight = null; });
    return this.inflight.then(() => this.state());
  }
  queueAutomaticPrepare() {
    if (this.prepareJob || typeof this.prepareChat !== 'function' || this.closed) return;
    const job = Promise.resolve().then(() => this.prepareChat({ automatic: true }))
      .catch(error => { if (!this.closed) { this.waitFor(error); } })
      .finally(() => { if (this.prepareJob === job) this.prepareJob = null; });
    this.prepareJob = job;
  }
  async apply() {
    if (this.prepareJob) { this.status = 'preparing'; return; }
    const chat = await this.getChat();
    if (this.closed) return;
    if (!chat?.state || typeof chat?.start !== 'function') { this.status = 'waiting-modules'; this.lastError = ''; return; }
    const gate = readReplyGate(this.stateDir);
    if (!gate.replySwitch) { this.status = 'off'; this.clearWait(); this.lastError = ''; this.deferUntil = 0; return; }
    if (!gate.policyEnabled) {
      this.status = 'waiting-policy';
      this.waitReason = gate.allowlistCount ? '私信许可未启用（chat-policy.enabled 未开启）。' : '请先保存已核对的许可名单并启用 chat-policy.enabled。';
      this.lastErrorCode = 'REPLY_POLICY_OFF'; this.nextRetryAt = null;
      return;
    }
    if (fs.existsSync(this.settingsGuard)) { this.status = 'waiting-settings'; this.clearWait(); return; }
    const chatState = chat.state();
    if (active(chatState)) { this.status = 'running'; this.clearWait(); this.lastError = ''; this.deferUntil = 0; return; }
    if (!chatState.policy?.allowlist?.length) { this.status = 'waiting-contacts'; this.clearWait(); return; }
    if (chatState.contacts?.some(item => ['inflight', 'delivery-uncertain'].includes(item.status))) {
      this.status = 'waiting-review'; this.waitReason = '有未确认发送，需先核对原收据；不会重置或重发。'; this.lastErrorCode = 'CHAT_PENDING_REVIEW';
      return;
    }
    if (Date.now() < this.deferUntil) { this.status = 'waiting'; return; }
    if (!await this.modelReady()) { this.status = 'waiting-model'; this.clearWait(); return; }
    const abort = new AbortController(); this.startAbort = abort; this.status = 'starting';
    try {
      await this.startChat(chat, { signal: abort.signal });
      if (this.closed || abort.signal.aborted) return;
      this.status = active(chat.state()) ? 'running' : 'waiting'; this.lastError = ''; this.deferUntil = 0; this.clearWait();
    } catch (error) {
      if (this.closed || abort.signal.aborted) return;
      if (active(chat.state())) { this.status = 'running'; this.lastError = ''; this.clearWait(); return; }
      this.lastError = explain(error);
      this.waitFor(error);
      if (error?.code === 'CHAT_PAGE_NOT_OPEN') this.queueAutomaticPrepare();
    } finally { if (this.startAbort === abort) this.startAbort = null; }
  }
  async close() {
    this.closed = true; clearInterval(this.timer); this.timer = null;
    this.startAbort?.abort(new Error('回复守护入口已关闭。'));
    await this.inflight;
    await this.prepareJob;
  }
}
