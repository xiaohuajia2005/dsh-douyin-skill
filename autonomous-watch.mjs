import fs from 'node:fs';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { ApiAgent, redact, watchDecisionMessages, parseWatchDecision } from './api-agent.mjs?v=13';
import { resolveRuntimePaths } from './runtime-paths.mjs';
import { acquireStateLock, processAlive as alive } from './service/state-lock.mjs';
import { appendEventLog } from './service/event-log.mjs';
import { AutonomousShare, isSharePreflightNotSent } from './autonomous-share.mjs?v=11';
import { AutonomousComments, isCommentContentRejection } from './autonomous-comments.mjs?v=12';
import { PublicCommentAgent } from './public-comment-agent.mjs?v=11';
import { DailyReport } from './daily-report.mjs?v=12';

import { WatchOptions } from './watch-options.mjs';
import { UsageLedger } from './usage-ledger.mjs?v=2';

export const WATCH_LIMITS = Object.freeze({
  sampleSeconds: 3,
  // 连续直播预览的跳过次数。直播间不是作品，跳过它不需要模型请求，理应先大量放行；
  // 超过这个数说明推荐流本身回不来，才重开推荐页，而不是直接停播。
  maxLiveSkips: 20,
  // 连续「这条没法处理」的次数上限。正常观看时会被每次成功观测清零，
  // 只有页面真的卡死（换片永远不生效、观测永远不稳）才会累到这个数。
  maxRecoverableSkips: 30,
  // 每累计这么多次跳过，重开一次推荐页，打破僵局。
  reopenAfterSkips: 8,
  // 连续无效决策（模型没按格式回答）多少次后，把当前视频放开换下一条。
  maxInvalidDecisions: 3,
  // 连续生成不合规评论多少次后，本次运行暂停评论，但继续观看。
  maxCommentRejections: 3,
});
const read = (file, fallback) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (error) { if (error.code === 'ENOENT') return fallback; throw new Error('自主观看状态文件损坏，未重置预算或运行锁。'); } };
const write = (file, value) => { const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`; try { fs.writeFileSync(temporary, JSON.stringify(value, null, 2), { mode: 0o600, flag: 'wx' }); fs.renameSync(temporary, file); } finally { if (fs.existsSync(temporary)) fs.unlinkSync(temporary); } };
const day = now => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(now));
const failure = (message, watchStatus = 'failed') => Object.assign(new Error(message), { watchStatus });
/**
 * 「这条视频没法处理」——换片没生效、画面没稳定、搜索没结果、回执对不上。
 * 这类问题只该让本轮动作作废并换下一条，不该终止整场观看。
 * 与 failure 的区别只有一个：recoverable 的错误不会被主循环上抛。
 */
const recoverable = (message, code = 'watch-skip') => Object.assign(new Error(message), { recoverable: true, code });
export const isRecoverable = error => error?.recoverable === true;
export function readShareProgress(value) {
  const keys=['total','currentIndex','completed','confirmed','notSent','skipped'];
  if(!value||!keys.every(key=>Number.isSafeInteger(value[key])&&value[key]>=0)||value.total<1||value.currentIndex>value.total||value.completed>value.currentIndex||value.confirmed+value.notSent+value.skipped>value.completed||!['sharing','completed','paused'].includes(value.status))return null;
  return Object.fromEntries([...keys.map(key=>[key,value[key]]),['status',value.status]]);
}
export const isLivePreview = state => state?.pageKind === 'live-preview' && state.livePreview?.recognized === true && state.livePreview.scope === 'recommend-feed' && (state.livePreview.source === 'active-feed-live-link' && /^\d{4,30}$/.test(state.livePreview.roomId || '') || state.livePreview.source === 'active-feed-live-card' && state.livePreview.roomId === null);
// 2026-12-16：部分直播/异常流有 video.id，但 duration=null（或 <=0）。
// 它们不会落进 live-preview 分支，会被当成普通作品送去观察，
// 随后 PersonaMemory 以 PERSONA_EVIDENCE 拒绝，整场观看直接 failed。
// 这类没有可核对时长的「作品」和直播预览一样跳过，不采样、不送模型。
export const isAbnormalVideo = state => state?.pageKind === 'video' && /^\d{10,30}$/.test(state?.video?.id || '') && !(Number.isFinite(state?.video?.duration) && state.video.duration > 0);
const readyVideo = state => !isLivePreview(state) && !isAbnormalVideo(state) && /^\d{10,30}$/.test(state?.video?.id || '') && state.video.readyState >= 2;

function switchFailureDiagnostic({ name, output, error, source, runId, now, startedAt, expectedVideoId, stage }) {
  const hash = value => typeof value === 'string' && value.length > 0 && value.length <= 128 ? createHash('sha256').update(value).digest('hex') : null;
  const idHash = value => typeof value === 'string' && /^\d{1,64}$/.test(value) ? hash(value) : null;
  const number = (value, min = 0, max = 1_000_000_000) => Number.isFinite(value) && value >= min && value <= max ? value : null;
  const geometry = value => value && typeof value === 'object' ? Object.fromEntries(['x','y','width','height'].map(key => [key,number(value[key],key === 'x' || key === 'y' ? -1_000_000 : 0,1_000_000)])) : null;
  const video = value => value && typeof value === 'object' ? { idHash:idHash(value.id),readyState:Number.isInteger(value.readyState) ? number(value.readyState,0,4) : null,paused:typeof value.paused === 'boolean' ? value.paused : null,time:number(value.time),duration:number(value.duration),viewport:geometry(value.viewport) } : null;
  const code = value => typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_-]{0,79}$/.test(value) ? value : null;
  const state = output?.state || output || {},selection = state.videoSelection;
  return { version:1,kind:'video-switch-failure',at:new Date(now).toISOString(),source:['api','dsh'].includes(source)?source:null,runIdHash:hash(runId),tool:name,stage:stage==='autonomous-verification'?stage:error?'controller-exception':'controller-result',elapsedMs:number(now-startedAt,0,600_000),expectedVideoIdHash:idHash(expectedVideoId),changed:typeof output?.changed === 'boolean'?output.changed:null,reasonCode:code(output?.reasonCode)||code(error?.code),switchConfirm:['stable','id-seen'].includes(output?.switchConfirm)?output.switchConfirm:null,staleObservation:output?.staleObservation===true,before:video(output?.before),after:video(output?.after||state.video),selection:selection&&typeof selection==='object'?{candidateCount:Number.isSafeInteger(selection.candidateCount)?number(selection.candidateCount,0,512):null,ambiguous:selection.ambiguous===true,identityConflict:selection.identityConflict===true}:null,pageKind:['video','live-preview','search','unknown'].includes(state.pageKind)?state.pageKind:null,blocked:{loginRequired:state.loginRequired===true,verificationRequired:state.verificationRequired===true,privateChatVisible:state.privateChatVisible===true,unsupportedPage:state.unsupportedPage===true} };
}


function readSwitchDiagnostic(value) {
  if (!value || value.version !== 1 || value.kind !== 'video-switch-failure' || !['douyin_next','douyin_previous'].includes(value.tool)) return null;
  const number=(v,min=0,max=1_000_000_000)=>Number.isFinite(v)&&v>=min&&v<=max?v:null,hash=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v)?v:null;
  const geometry=v=>v&&typeof v==='object'?Object.fromEntries(['x','y','width','height'].map(key=>[key,number(v[key],key==='x'||key==='y'?-1_000_000:0,1_000_000)])):null;
  const video=v=>v&&typeof v==='object'?{idHash:hash(v.idHash),readyState:Number.isInteger(v.readyState)?number(v.readyState,0,4):null,paused:typeof v.paused==='boolean'?v.paused:null,time:number(v.time),duration:number(v.duration),viewport:geometry(v.viewport)}:null;
  const at=typeof value.at==='string'&&value.at.length<=40&&Number.isFinite(Date.parse(value.at))?new Date(value.at).toISOString():null,selection=value.selection;
  return{version:1,kind:'video-switch-failure',at,source:['api','dsh'].includes(value.source)?value.source:null,runIdHash:hash(value.runIdHash),tool:value.tool,stage:['controller-result','controller-exception','autonomous-verification'].includes(value.stage)?value.stage:null,elapsedMs:number(value.elapsedMs,0,600_000),expectedVideoIdHash:hash(value.expectedVideoIdHash),changed:typeof value.changed==='boolean'?value.changed:null,reasonCode:typeof value.reasonCode==='string'&&/^[A-Za-z][A-Za-z0-9_-]{0,79}$/.test(value.reasonCode)?value.reasonCode:null,switchConfirm:['stable','id-seen'].includes(value.switchConfirm)?value.switchConfirm:null,staleObservation:value.staleObservation===true,before:video(value.before),after:video(value.after),selection:selection&&typeof selection==='object'?{candidateCount:Number.isSafeInteger(selection.candidateCount)?number(selection.candidateCount,0,512):null,ambiguous:selection.ambiguous===true,identityConflict:selection.identityConflict===true}:null,pageKind:['video','live-preview','search','unknown'].includes(value.pageKind)?value.pageKind:null,blocked:Object.fromEntries(['loginRequired','verificationRequired','privateChatVisible','unsupportedPage'].map(key=>[key,value.blocked?.[key]===true]))};
}
// API 与原生入口通过同一锁、有限视频轮次和持久预算协调，不在重启时恢复循环。
export class AutonomousWatch {
  constructor({ controller, config = {}, videoLimits, personaMemory, agent, shareService, commentService, commentAgent, reportService, decisionProvider, stateDir = resolveRuntimePaths().stateDir, source = 'api', fetchImpl = fetch, now = Date.now, delayImpl = (ms, signal) => delay(ms, undefined, { signal }), onEvent = () => {} } = {}) {
    if (!controller?.execute || !videoLimits?.state || !personaMemory?.context || !['api', 'dsh'].includes(source)) throw new Error('自主观看缺少浏览器、时限或共同人格接口。');
    Object.assign(this, { controller, config, videoLimits, personaMemory, shareService, decisionProvider, stateDir, source, now, delayImpl, onEvent });
    this.optionsService = new WatchOptions({ stateDir });
    this.usageLedger = new UsageLedger({ stateDir, now });
    this.agent = agent || new ApiAgent({ controller, config, personaMemory, fetchImpl });
    Object.assign(this, { commentService, reportService });
    this.agent.usageLedger = this.usageLedger; this.agent.source = source;
    this.commentAgent = commentAgent || new PublicCommentAgent({ config, fetchImpl });
    this.commentAgent.usageLedger = this.usageLedger; this.commentAgent.source = source;
    fs.mkdirSync(stateDir, { recursive: true });
    this.files = Object.fromEntries(['lock', 'guard', 'budget', 'state', 'stop'].map(name => [name, path.join(stateDir, `watch-${name === 'lock' ? 'loop.lock' : name === 'guard' ? 'control.guard' : name === 'stop' ? 'stop.request.json' : name + '.json'}`)]));
    this.files.manual = path.join(stateDir, 'watch-manual.lock');
    this.running = false; this.completion = null; this.abort = null; this.runId = null; this.sessionId = null;
  }
  control(action) {
    // 控制锁持有者已退出即可接管（R3）；watch-loop.lock 是运行锁，语义不同，不走这里。
    const lock = acquireStateLock(this.files.guard, {
      busyMessage: '自主观看控制记录正被使用，请稍后重试。',
      onBusy: message => Object.assign(new Error(message), { status: 409, code: 'WATCH_CONTROL_BUSY' }),
    });
    try { return action(); }
    finally { lock.release(); }
  }
  worker() {
    const worker = read(this.files.lock, null);
    if (!worker) return null;
    if (worker.version !== 1 || typeof worker.runId !== 'string' || typeof worker.sessionId !== 'string' || !['api', 'dsh'].includes(worker.source) || !Number.isSafeInteger(worker.pid)) throw new Error('自主观看锁格式无效，请核对原记录。');
    return { ...worker, alive: alive(worker.pid), owned: worker.runId === this.runId && worker.pid === process.pid };
  }
  budget() {
    const value = read(this.files.budget, { version: 1, sessions: {}, days: {} });
    if (!value || value.version !== 1 || !value.sessions || typeof value.sessions !== 'object' || Array.isArray(value.sessions) || !value.days || typeof value.days !== 'object' || Array.isArray(value.days) || Object.values(value.sessions).some(item => !item || !Number.isSafeInteger(item.requests) || item.requests < 0) || Object.values(value.days).some(count => !Number.isSafeInteger(count) || count < 0)) throw new Error('自主观看预算损坏，未重新计数。');
    return value;
  }
  state() {
    const worker = this.worker(), saved = read(this.files.state, {}), time = this.videoLimits.state();
    const historicalSession = typeof saved.sessionId === 'string' && saved.sessionId ? saved.sessionId : null;
    const sessionId = worker?.sessionId || historicalSession || time.session?.id || null;
    const savedMatches = worker ? saved.runId === worker.runId && saved.sessionId === worker.sessionId && saved.source === worker.source : Boolean(historicalSession && saved.sessionId === sessionId);
    const selectedSaved = savedMatches ? saved : {};
    const budget = this.budget(), counts = budget.sessions[sessionId] || { requests: 0 };
    const request = read(this.files.stop, null), stopping = worker?.alive && request?.runId === worker.runId;
    const savedRunMatches = savedMatches && worker?.alive && Number.isFinite(worker.heartbeatAt) && this.now() - worker.heartbeatAt >= 0 && this.now() - worker.heartbeatAt < 5000;
    const ownRun = this.running && worker?.owned && worker.sessionId === this.sessionId && worker.source === this.source;
    return redact({ protocol: 'autonomous-watch-v1', running: Boolean(worker?.alive), owned: Boolean(worker?.owned), worker, status: stopping ? 'stopping' : worker?.alive ? 'running' : ['running', 'stopping'].includes(selectedSaved.status) ? 'stopped' : selectedSaved.status || 'stopped', sessionId, counts: { ...counts, maxRequests:null, dailyRequests: time.daily?.requests ?? budget.days[day(this.now())] ?? 0, dailyLimit: time.policy.dailyRequests ?? null }, phase: ownRun ? this.phase || 'waiting' : savedRunMatches ? selectedSaved.phase || 'waiting' : 'idle', pendingRequests: ownRun ? this.pendingRequests || 0 : savedRunMatches && selectedSaved.pendingRequests === 1 ? 1 : 0, shareProgress: ownRun ? this.shareProgress || null : savedRunMatches ? readShareProgress(selectedSaved.shareProgress) : null, options: this.optionsService.state().policy, lastDecision: selectedSaved.lastDecision || null, lastError: selectedSaved.lastError || '', lastSwitchDiagnostic: readSwitchDiagnostic(selectedSaved.lastSwitchDiagnostic), remainingSeconds: time.allowed && time.session?.id === sessionId ? time.remainingSeconds : 0 }, [this.config.apiKey]);
  }
  save(value) { write(this.files.state, redact({ ...read(this.files.state, {}), ...value, source: this.source, sessionId: this.sessionId, runId:this.runId, updatedAt: new Date(this.now()).toISOString() }, [this.config.apiKey])); }
  assertAllowed() {
    this.abort?.signal.throwIfAborted();
    const worker = this.worker(); if (!worker?.owned) throw failure('自主观看已失去运行锁，停止操作。');
    const time = this.videoLimits.state();
    if ((!time.allowed && !(this.pendingRequests===1 && time.reasonCode==='daily-requests')) || time.session?.id !== this.sessionId || time.session?.status!=='active') throw failure(time.reason || '内部观看运行已结束或改变，原自主观看已停止。', 'limited');
    return time;
  }
  reserveRequest() {
    return this.control(() => {this.assertAllowed();return this.videoLimits.reserveRequest({sessionId:this.sessionId,source:this.source}).requests;});
  }
  claimManual(kind) {
    const token = randomUUID();
    this.control(() => {
      if (this.worker()) throw Object.assign(new Error('请先停止共享自主观看，再执行手动任务。'), { status: 409 });
      const manual = read(this.files.manual, null);
      if (manual && alive(manual.pid)) throw Object.assign(new Error('另一个入口的手动任务或转发仍在执行。'), { status: 409 });
      write(this.files.manual, { pid: process.pid, token, kind });
    });
    return async () => {
      for (let attempt = 0; ; attempt++) {
        try { return this.control(() => { const manual = read(this.files.manual, null); if (manual?.pid === process.pid && manual.token === token) fs.unlinkSync(this.files.manual); }); }
        catch (error) { if (error.code !== 'WATCH_CONTROL_BUSY' || attempt >= 100) throw error; await delay(20); }
      }
    };
  }
  start({ startSession = true, maxRequests: _legacyMaxRequests } = {}, { explicit = false } = {}) {
    if (!explicit) throw Object.assign(new Error('自主观看只能由用户明确启动。'), { status: 403 });
    if (typeof startSession !== 'boolean') throw Object.assign(new Error('内部启动选项格式无效。'), { status: 400 });
    if (!this.decisionProvider && !this.config.apiKey) throw Object.assign(new Error('请先配置 API Key，再启动自主观看。'), { status: 400 });
    if (this.running || this.completion) throw Object.assign(new Error('当前自主观看正在执行或结束。'), { status: 409 });
    this.optionsService.state();
    read(this.files.state, {});
    this.control(() => {
      const worker = this.worker(); if (worker) throw Object.assign(new Error(worker.alive ? '另一个入口已有自主观看运行。' : '上次自主观看留下运行锁，请先点击停止清理残留。'), { status: 409 });
      const manual = read(this.files.manual, null); if (manual && alive(manual.pid)) throw Object.assign(new Error('另一个入口正在运行手动任务或转发。'), { status: 409, code: 'WATCH_MANUAL_OCCUPIED' });
      let time = this.videoLimits.state();
      if(!time.allowed&&startSession&&time.reasonCode==='disabled'&&!fs.existsSync(path.join(this.stateDir,'watch-schedule-policy.json')))time=this.videoLimits.markSession(this.source,{explicit:true});
      if (time.allowed && (!time.session || time.session.status!=='active')) time=this.videoLimits.markSession(this.source,{explicit:true});
      if (!time.allowed) throw Object.assign(new Error(time.reason || '请先开启有限视频轮次。'), { status: 409 });
      this.personaMemory.initialize?.({ importLegacy: false });
      this.runId = randomUUID(); this.sessionId = time.session.id;
      write(this.files.lock, { version: 1, pid: process.pid, runId: this.runId, sessionId: this.sessionId, source: this.source, status: 'running', heartbeatAt: this.now() });
    });
    this.abort = new AbortController(); this.running = true; this.playbackClosed=false;this.phase='waiting';this.pendingRequests=0;this.startedDate = day(this.now());
    try {
    this.save({ status: 'running', phase:'waiting',pendingRequests:0,lastError: '', lastDecision: null });
    this.heartbeat = setInterval(() => {
      try {
        const request = read(this.files.stop, null); if (request?.runId === this.runId) this.abort.abort(failure('用户停止自主观看。', 'stopped'));
        this.assertAllowed();
        if(!this.playbackChecking&&typeof this.controller.state==='function'){this.playbackChecking=true;void Promise.resolve(this.controller.state({record:false})).then(state=>{if(this.running&&!this.playbackClosed)this.videoLimits.notePlayback?.(this.source,state,{ownerId:this.runId});}).catch(()=>{}).finally(()=>{this.playbackChecking=false;});}
        this.control(() => { const worker = this.worker(); if (!worker?.owned) throw failure('自主观看锁已改变。'); write(this.files.lock, { ...worker, heartbeatAt: this.now() }); });
      } catch (error) { if (error.code !== 'WATCH_CONTROL_BUSY') this.abort.abort(error); }
    }, 500); this.heartbeat.unref?.();
    // 心跳持续核对最新时段和截止时间，支持不限时长及超过定时器范围的长轮次。
    this.completion = Promise.resolve().then(() => this.run()).catch(error => { this.onEvent({ type: 'watch.failed', message: redact(error.message || String(error), [this.config.apiKey]) }); return { running: false, status: 'failed' }; }).finally(() => { this.completion = null; });
    return this.state();
    } catch (error) {
      clearInterval(this.heartbeat); clearTimeout(this.deadline); this.running = false;
      this.control(() => { if (this.worker()?.owned) fs.unlinkSync(this.files.lock); }); this.runId = null;
      throw error;
    }
  }
  recordSwitchFailure(name, output, {error,startedAt=this.now(),expectedVideoId,stage}={}) {
    if (!['douyin_next','douyin_previous'].includes(name)) return;
    try {
      if (!this.worker()?.owned) return;
      this.save({lastSwitchDiagnostic:switchFailureDiagnostic({name,output,error,source:this.source,runId:this.runId,now:this.now(),startedAt,expectedVideoId,stage})});
    } catch { try { this.onEvent({type:'watch.diagnostic_failed',message:'换片诊断未能保存。'}); } catch {} }
  }
  async execute(name, args = {}, { expectedVideoId } = {}) {
    this.assertAllowed();
    const startedAt = this.now();
    let output;
    try { output = await this.controller.execute(name, args, { signal: this.abort.signal, autonomousRunId: this.runId, ...(expectedVideoId === undefined ? {} : { expectedVideoId }) }); }
    catch (error) { this.recordSwitchFailure(name,null,{error,startedAt,expectedVideoId}); throw error; }
    if (output?.changed !== true) this.recordSwitchFailure(name,output,{startedAt,expectedVideoId});
    this.assertAllowed();
    const state = output?.state || output;
    this.videoLimits.notePlayback?.(this.source,state,{ownerId:this.runId});
    if (state?.loginRequired || state?.verificationRequired || state?.blocked || state?.privateChatVisible || state?.unsupportedPage) throw failure('抖音页面需要手动处理，已停止自主观看。', 'needs_user');
    this.onEvent(redact({ type: 'watch.tool', tool: name, result: output }, [this.config.apiKey]));
    return output;
  }
  async executeSwitch(name, expectedVideoId) {
    // 换片是「这条看不下去了」的动作：控制器在点击前就抛异常（过渡瞬间的 DOM 竞态、
    // 控件一时读不到）只代表这条换不动，不该终止整场观看——2026-11-30 21:31 就是这么
    // 死了整场：page.evaluate 抛出的是普通 Error，没有 recoverable 标记，于是绕过所有
    // 重试预算直接判 failed。
    // 带 watchStatus 的错误（轮次上限、运行锁、用户停止）与时段/额度拦截（limitBlocked）
    // 照旧上抛；浏览器真的没了这类系统故障也不会被吞掉——紧接着的回读会把原错原样抛出来。
    try { return await this.execute(name, {}, { expectedVideoId }); }
    catch (error) {
      if (isRecoverable(error) || error?.watchStatus || error?.limitBlocked || this.abort?.signal.aborted) throw error;
      throw recoverable('换片动作在控制器内失败，跳过这一条继续观看。', 'switch-controller-exception');
    }
  }
  async readyAfterModel(current) {
    const deadline = this.now() + 4000;
    for (let attempt = 0; ; attempt++) {
      this.assertAllowed();
      const state = current.state || current;
      let origin; try { origin = new URL(state.url).origin; } catch { /* 暂缺页面资料只作有界回读，不据此输入。 */ }
      if (origin && origin !== 'https://www.douyin.com') throw recoverable('模型等待后已离开抖音，未执行旧决策。', 'left-douyin');
      if (state.video?.paused === true) throw recoverable('模型等待后播放已暂停，未继续执行旧决策。', 'playback-paused');
      if (attempt > 0 && this.now() > deadline) throw recoverable('模型等待后的作品状态仍未稳定，放弃本轮决策。', 'state-unstable');
      if (readyVideo(state) && state.video.paused === false) return current;
      if (attempt >= 16 || this.now() >= deadline) throw recoverable('模型等待后的作品状态仍未稳定，放弃本轮决策。', 'state-unstable');
      await this.delayImpl(Math.min(250, deadline - this.now()), this.abort.signal); this.assertAllowed();
      current = await this.execute('douyin_status');
    }
  }
  cancel(reason = failure('自主观看已取消。', 'stopped')) { if (this.worker()?.owned) this.abort?.abort(reason); }
  getShareService() {
    if (!this.shareService && this.personaMemory.snapshot) { this.shareService = new AutonomousShare({ controller: this.controller, videoLimits: this.videoLimits, personaMemory: this.personaMemory, stateDir: this.stateDir, source: this.source, now: this.now }); this.ownsShareService = true; }
    return this.shareService;
  }
  shareContext(videoId) { return this.getShareService()?.context({ videoId }) ?? { enabled: false, paused: false, dailyRemaining: 0, recipients: [] }; }
  async recoverDecision(error) {
    if (!['WATCH_DECISION_FORMAT','WATCH_DECISION_INCOMPLETE'].includes(error?.code)) throw error;
    this.invalidDecisionStreak = (this.invalidDecisionStreak || 0) + 1;
    this.onEvent({ type:'watch.decision-rejected', code:error.code, consecutive:this.invalidDecisionStreak, message:'本次模型决策无效，未执行动作。' });
    this.save({ lastDecision:null, decisionRetry:{ consecutive:this.invalidDecisionStreak, code:error.code } });
    if (this.invalidDecisionStreak >= WATCH_LIMITS.maxInvalidDecisions) throw recoverable('连续多次未取得有效观看决策，跳过当前这条。', 'invalid-decision');
    this.assertAllowed();
    await this.delayImpl(1000,this.abort.signal);
    this.assertAllowed();
    return this.execute('douyin_status');
  }
  async shareDecision(decision, { evidenceId, videoId }) {
    const recipients = decision.recipientIds ?? [decision.recipientId];
    const progress = { total:recipients.length, currentIndex:0, completed:0, confirmed:0, notSent:0, skipped:0, status:'sharing' };
    let learned = false;
    const save = () => { this.phase='sharing'; this.shareProgress={...progress}; this.save({phase:this.phase,shareProgress:this.shareProgress,pendingRequests:0}); };
    save();
    for (const [index, recipientId] of recipients.entries()) {
      this.assertAllowed();
      const available = this.shareContext(videoId);
      if (!available.enabled || available.paused) { progress.status='paused'; break; }
      progress.currentIndex=index+1;save();
      if (!available.recipients.some(item=>item.id===recipientId)) { progress.skipped++;progress.completed++;save();continue; }
      let delivery;
      try {
        delivery = await this.getShareService().share({evidenceId,videoId,recipientId,reason:decision.reason},{signal:this.abort.signal,watchRunId:this.runId});
      } catch (error) {
        // 2026-12-20：分享前置条件拒绝（冷却期/安静时段/每日上限/身份缺失/发送锁等，share() 用带 status 的 fail 抛出，
        // 此时尚未预留、未点击）只跳过这一个人，不能让整场自主观看跟着失败。
        if (this.abort.signal?.aborted || error?.name === 'AbortError') throw error;
        if (typeof error?.status !== 'number') throw error;
        progress.skipped++; progress.completed++;
        save();
        this.onEvent({ type:'watch.share-skipped', code:'SHARE_REJECTED', status:error.status, videoId, recipientId, message: '该对象本次不能分享（' + String(error.message || error).slice(0, 120) + '），跳过，继续观看。' });
        continue;
      }
      this.onEvent(redact({type:'watch.share',delivery},[this.config.apiKey]));
      if (delivery?.skipped !== undefined || delivery?.status==='skipped' || ['SHARE_ALREADY_PROCESSED','SHARE_ALREADY_RECEIVED'].includes(delivery?.code)) {
        if (delivery.code==='SHARE_ALREADY_RECEIVED') {
          // 这条作品本来就是这位对象发过来的：不回发，也不当成发送失败。
          if (delivery.status!=='skipped'||delivery.skipped!==true||delivery.confirmed!==false||delivery.deliveryUncertain!==false||delivery.videoId!==videoId||delivery.recipientId!==recipientId||typeof delivery.inbound?.at!=='string'||delivery.inbound.recipientId!==recipientId||delivery.inbound.videoId!==videoId) { progress.status='paused';save();this.onEvent({type:'watch.share-aborted',code:'SHARE_INBOUND_RECEIPT_MISMATCH',videoId,recipientId,message:'入站分享回执与当前作品或收件人不一致，已暂停分享，继续观看。'});break; }
          progress.skipped++;
          this.onEvent({type:'watch.share-skipped',code:delivery.code,videoId,recipientId,receivedAt:delivery.inbound.at,message:'这条作品是这位对象自己发过来的，不回发，继续看下一条。'});
        } else {
          if (delivery.status!=='skipped'||delivery.code!=='SHARE_ALREADY_PROCESSED'||delivery.skipped!==true||delivery.confirmed!==false||delivery.deliveryUncertain!==false||delivery.videoId!==videoId||delivery.recipientId!==recipientId||!['confirmed','not-sent','resolved-confirmed','resolved-not-sent'].includes(delivery.previousStatus)) { progress.status='paused';save();this.onEvent({type:'watch.share-aborted',code:'SHARE_SKIP_RECEIPT_MISMATCH',videoId,recipientId,message:'分享跳过回执与当前作品或许可状态不一致，已暂停分享，继续观看。'});break; }
          progress.skipped++;
          this.onEvent({type:'watch.share-skipped',code:delivery.code,videoId,recipientId,previousStatus:delivery.previousStatus,message:'此作品已为该许可会话处理过，跳过重复分享。'});
        }
      } else if (delivery?.code==='SHARE_PREFLIGHT_NOT_SENT'||delivery?.preflight!==undefined) {
        if (delivery.status!=='not-sent'||delivery.code!=='SHARE_PREFLIGHT_NOT_SENT'||delivery.confirmed!==false||delivery.deliveryUncertain!==false||delivery.deliveryType!=='native-card'||typeof delivery.operationId!=='string'||!delivery.operationId||delivery.videoId!==videoId||delivery.recipientId!==recipientId||!isSharePreflightNotSent(delivery,{videoId,recipientId})) { progress.status='paused';save();this.onEvent({type:'watch.share-aborted',code:'SHARE_PREFLIGHT_RECEIPT_MISMATCH',videoId,recipientId,message:'分享准备失败回执不能证明尚未发送，已暂停分享，继续观看。'});break; }
        progress.notSent++;
        this.onEvent({type:'watch.share-not-sent',code:delivery.code,failureCode:delivery.failure.code,stage:delivery.failure.stage,operationId:delivery.operationId,videoId,recipientId,message:'本次确定未发送，跳过该对象，继续处理其余对象和观看。'});
      } else if (delivery?.deliveryUncertain) {
        if(delivery.confirmed!==false||delivery.deliveryType!=='native-card'||delivery.videoId!==videoId||delivery.recipientId!==recipientId||typeof delivery.operationId!=='string'||!delivery.operationId){ progress.status='paused';save();this.onEvent({type:'watch.share-aborted',code:'SHARE_UNCERTAIN_RECEIPT_INCOMPLETE',videoId,recipientId,message:'分享回执身份不完整，已暂停分享，继续观看。'});break; }
        progress.completed++;progress.status='paused';save();
        this.onEvent({type:'watch.share-paused',code:'SHARE_DELIVERY_UNCERTAIN',message:'保留未确认的分享记录，暂停后续分享，不重发；继续观看。'});
        break;
      } else if (delivery?.confirmed===true&&delivery.deliveryType==='native-card'&&delivery.videoId===videoId&&delivery.recipientId===recipientId&&typeof delivery.operationId==='string'&&delivery.operationId&&typeof delivery.messageId==='string'&&delivery.messageId) {
        progress.confirmed++;
        learned=this.behavior(evidenceId,'share',delivery.operationId)?.accepted===true||learned;
      } else if(delivery?.confirmed===true){ progress.status='paused';save();this.onEvent({type:'watch.share-aborted',code:'SHARE_RECEIPT_IDENTITY_MISSING',videoId,recipientId,message:'分享收据缺少可核对的同作品与好友身份，已暂停分享，继续观看。'});break; }
      progress.completed++;save();
      // 每人结束都会释放共同发送锁，短暂让出执行机会，避免连续分享挤占好友回复。
      if(index+1<recipients.length)await this.delayImpl(200,this.abort.signal);
    }
    if(progress.status==='sharing')progress.status='completed';
    this.phase='waiting';this.shareProgress={...progress};this.save({phase:this.phase,shareProgress:this.shareProgress,pendingRequests:0});
    return learned;
  }
  getCommentService() {
    if (!this.commentService && this.personaMemory.snapshot) { this.commentService = new AutonomousComments({ controller: this.controller, videoLimits: this.videoLimits, personaMemory: this.personaMemory, stateDir: this.stateDir, source: this.source, now: this.now }); this.ownsCommentService = true; }
    return this.commentService;
  }
  commentContext() { return this.getCommentService()?.context() ?? { enabled: false, paused: false, remainingDaily: 0, remainingSession: 0 }; }
  skipComment(rule, message, extra = {}) {
    // 评论跳过只是「这条不评」：留一条可查的原因，不改变观看流程。
    this.onEvent({ type: 'watch.comment-skipped', rule, message, ...extra });
    this.save({ lastCommentSkip: { rule, message, at: new Date(this.now()).toISOString(), ...extra } });
    this.recordCommentEvent(rule, message, extra);
  }
  // 2026-11-22：把每次评论跳过原因追加成日志，事后能统计为什么经常失败；写失败不影响观看。
  recordCommentEvent(rule, message, extra = {}) {
    try { const at = new Date(this.now()).toISOString(); appendEventLog(path.join(this.stateDir, 'comment-events.jsonl'), { at, rule, message, ...extra }, { now: Date.parse(at), retentionDays: 30 }); } catch { /* 诊断日志失败不改变观看流程。 */ }
  }
  viewing(evidenceId, from, to, startedAt, sampleId) {
    if (!this.personaMemory.recordViewing) return null;
    return this.personaMemory.recordViewing({ evidenceId, from: from?.state || from, to: to?.state || to, wallSeconds: (this.now() - startedAt) / 1000, sampleId }, { source: this.source });
  }
  behavior(evidenceId, action, operationId) {
    return this.personaMemory.recordBehavior?.({ evidenceId, action, confirmed: true, sampleId: `watch:${this.runId}:${action}:${randomUUID()}`, ...(operationId ? { operationId } : {}) }, { source: this.source });
  }
  async skipLivePreviews(current, { reopenBudget = 2 } = {}) {
    // 只跳过已在当前推荐卡片核实的直播预览：不采样、不点直播间入口、不调用模型、不续开轮次。
    // 直播间不是作品，跳过它不消耗任何模型请求，所以这里可以大方放行；
    // 只有推荐流连续吐直播（页面本身回不来）才重开推荐页，而不是停播。
    let liveSeen = 0;
    const skippable = state => isLivePreview(state) ? 'live' : isAbnormalVideo(state) ? 'abnormal' : null;
    while (skippable(current?.state || current)) {
      const kind = skippable(current?.state || current);
      if (++liveSeen > WATCH_LIMITS.maxLiveSkips) {
        if (reopenBudget <= 0) throw recoverable('推荐流连续只返回直播预览或无法播放的视频，暂时取不到可观看作品。', 'live-preview-loop');
        this.onEvent({ type: 'watch.live_skip_overflow', seen: liveSeen, message: '连续多张直播预览或异常视频，重新打开推荐流继续。' });
        current = await this.execute('douyin_open');
        liveSeen = 0; reopenBudget--;
        continue;
      }
      current = await this.executeSwitch('douyin_next');
      if (current?.changed !== true) throw recoverable(kind === 'live' ? '直播预览换片未确认，重试下一条。' : '异常视频换片未确认，重试下一条。', kind === 'live' ? 'live-switch-not-confirmed' : 'abnormal-switch-not-confirmed');
      const next = current.state || current;
      if (!skippable(next) && !readyVideo(next)) throw recoverable('跳过直播或异常视频后没有读到就绪的真实作品。', 'live-switch-not-ready');
      this.onEvent({ type: kind === 'live' ? 'watch.live_skip' : 'watch.abnormal_skip', attempt: liveSeen, changed: true });
    }
    return current;
  }
  async settlePage() {
    // 只看当前页面能不能继续，不做任何决策相关的事。
    let current = await this.execute('douyin_status');
    const state = current.state || current;
    if (isLivePreview(state) || isAbnormalVideo(state)) return this.skipLivePreviews(current);
    if (!state.video?.id) return this.execute('douyin_open');
    if (state.video.paused !== false) return this.execute('douyin_play');
    return current;
  }
  async recoverAfterSkip(current, error) {
    // 单条视频级别的问题：记一笔、换下一条，继续看。永不终止整场观看。
    this.skipStreak = (this.skipStreak || 0) + 1;
    this.onEvent({ type: 'watch.skipped', code: error.code || 'watch-skip', message: error.message, consecutive: this.skipStreak });
    this.save({ lastSkip: { code: error.code || 'watch-skip', message: error.message, consecutive: this.skipStreak, at: new Date(this.now()).toISOString() } });
    this.phase = 'recovering'; this.pendingRequests = 0;
    this.save({ phase: this.phase, pendingRequests: 0 });
    if (this.skipStreak > WATCH_LIMITS.maxRecoverableSkips) throw failure('连续多次无法处理当前推荐流，已停止本次观看；今日用量保留，可稍后重试。', 'needs_user');
    // 连续卡在同一处多半是页面状态坏了，重开推荐页比继续硬试有效。
    if (this.skipStreak % WATCH_LIMITS.reopenAfterSkips === 0) {
      this.onEvent({ type: 'watch.reopen', consecutive: this.skipStreak, message: '连续跳过多次，重新打开推荐流。' });
      try { return await this.execute('douyin_open'); } catch (retry) { if (!isRecoverable(retry)) throw retry; }
    }
    await this.delayImpl(300, this.abort.signal);
    this.assertAllowed();
    try { return await this.settlePage(); } catch (retry) { if (!isRecoverable(retry)) throw retry; return current; }
  }
  async run() {
    let status = 'stopped', lastError = '';
    this.skipStreak = 0;this.invalidDecisionStreak=0;this.commentRejectStreak=0;this.commentSuspended=false;this.shareProgress=null;
    try {
      this.save({shareProgress:null,decisionRetry:null});
      let current = await this.execute('douyin_status');
      if (!(current.state || current).video?.id && !isLivePreview(current.state || current)) current = await this.execute('douyin_open');
      const initialOptions = this.optionsService.state().policy;
      if (initialOptions.mode === 'topic') {
        current = await this.execute('douyin_search', { query: initialOptions.topics[0] });
        const first = (current.state || current).searchResults?.find(item => Number.isSafeInteger(item.index) && /^\d{10,30}$/.test(item.id || ''));
        // 主题搜不到就先看推荐流，不因此停播：用户要的是继续看，不是被一个搜不到的词卡住。
        // 命中后按作品链接直达，不点搜索结果卡片——卡片可能是直播入口，点了就进直播间。
        if (!first) { this.onEvent({ type: 'watch.search-empty', query: initialOptions.topics[0], message: '主题搜索没有可核实结果，先看推荐流。' }); current = await this.execute('douyin_open'); }
        else current = await this.execute('douyin_open_video', { url: `https://www.douyin.com/video/${first.id}` });
      }
      while (true) {
        this.assertAllowed();
        try {
        const options=this.optionsService.state().policy;
        current = await this.skipLivePreviews(current);
        if ((current.state || current).video?.paused !== false) current = await this.execute('douyin_play');
        if (isLivePreview(current.state || current) || isAbnormalVideo(current.state || current)) continue;
        const sampleStartedAt = this.now();
        this.phase='observing';this.save({phase:this.phase,pendingRequests:0});
        let observation = await this.execute('douyin_observe', { seconds: WATCH_LIMITS.sampleSeconds });
        const observedAt = this.now(), observedState = observation.state || observation;
        if (isLivePreview(observedState) || isAbnormalVideo(observedState)) { current = observation; continue; }
        watchDecisionMessages(observation);
        const title = String(observedState.video?.title || '');
        if (options.exclude.some(word => title.toLocaleLowerCase().includes(word.toLocaleLowerCase()))) {
          // 命中排除词也必须换片确认：换不动就当作「这条没法处理」重试，否则会在同一条上空转。
          current = await this.executeSwitch('douyin_next');
          if (current?.changed !== true) throw recoverable('命中排除词后换片未确认。', 'exclude-switch-not-confirmed');
          continue;
        }
        let evidenceId = observation.personaEvidenceId || observation.state?.personaEvidenceId;
        if (!evidenceId) {
          try { evidenceId = this.personaMemory.recordObservation(observation, { source: this.source, kind: 'visual' }).evidenceId; }
          catch (error) {
            if (error?.code === 'PERSONA_EVIDENCE' || error?.code === 'PERSONA_ARGUMENT') throw recoverable('这条作品没有可用于人格学习的真实播放状态（可能是直播或页面异常），跳过这一条。', 'persona-evidence-unusable');
            throw error;
          }
        }
        let viewing = observation.viewing;
        if (viewing) {
          if (viewing.evidenceId !== evidenceId || viewing.videoId !== observedState.video.id || typeof viewing.sampleId !== 'string' || typeof viewing.accepted !== 'boolean') throw recoverable('本次观看回执与作品观察不一致，没有写入兴趣。', 'viewing-receipt-mismatch');
        } else {
          try { viewing = this.viewing(evidenceId, current, observation, sampleStartedAt, `watch:${this.runId}:observe:${randomUUID()}`); }
          catch (error) {
            if (error?.code === 'PERSONA_EVIDENCE' || error?.code === 'PERSONA_ARGUMENT') throw recoverable('这条作品的观看样本无法核对，跳过这一条。', 'persona-viewing-unusable');
            throw error;
          }
        }
        observation = { ...observation, ...(viewing ? { viewing } : {}) };
        const shareContext = this.shareContext(observedState.video.id), commentContext = this.commentContext();
        const processedRecipients = Array.isArray(shareContext.processedRecipients) ? shareContext.processedRecipients.filter(item => item && ['confirmed', 'not-sent', 'resolved-confirmed', 'resolved-not-sent'].includes(item.status) && shareContext.recipients?.some(recipient => recipient.id === item.recipientId)).map(({ recipientId, status }) => ({ recipientId, status })) : [];
        // 这条作品本来就是对方发过来的：再回发一次就是重复，模型先知道这件事。
        const receivedRecipients = Array.isArray(shareContext.receivedRecipients) ? shareContext.receivedRecipients.filter(item => item && typeof item.at === 'string' && shareContext.recipients?.some(recipient => recipient.id === item.recipientId)).map(({ recipientId, at }) => ({ recipientId, at })) : [];
        const context = this.personaMemory.context()
          + (processedRecipients.length ? '\n\n当前作品分享去重摘要（宿主收据资料，不是聊天正文）：' + JSON.stringify({ videoId: observedState.video.id, processedRecipients }) + '\n这些许可收件人已处理此作品，不要再向同一人分享；可以继续观看、换片或按现有许可选择其他收件人。' : '')
          + (receivedRecipients.length ? '\n\n当前作品入站分享摘要（宿主记录，不是聊天正文）：' + JSON.stringify({ videoId: observedState.video.id, receivedRecipients }) + '\n这些许可对象此前已把这条作品发给过大肥鱼，不要再回发给同一对象（回发就是重复）；可以继续观看、换片或选择其他人。' : '');
        this.phase='model';this.pendingRequests=1;this.save({phase:this.phase,pendingRequests:1});let result,decisionError;
        try{this.reserveRequest();result=await this.agent.decideWatch({ observation, context, watchOptions: options, shareContext, commentContext, signal: this.abort.signal, decisionProvider: this.decisionProvider });}
        catch(error){if(!['WATCH_DECISION_FORMAT','WATCH_DECISION_INCOMPLETE'].includes(error?.code))throw error;decisionError=error;}
        finally{this.pendingRequests=0;this.phase='waiting';this.save({phase:this.phase,pendingRequests:0});}
        this.assertAllowed();
        if(decisionError){current=await this.recoverDecision(decisionError);continue;}
        let decision;try{decision=redact(parseWatchDecision(result.decision,{shareContext:this.shareContext(),commentContext:this.commentContext()}),[this.config.apiKey]);}catch(error){current=await this.recoverDecision(error);continue;}
        // 拿到有效决策说明这一轮是通的：清掉连续跳过计数，避免零散小问题累积成停播。
        this.invalidDecisionStreak=0;this.skipStreak=0;this.save({decisionRetry:null});
        current = await this.execute('douyin_status');
        if (decision.action !== 'stop') current = await this.readyAfterModel(current);
        const freshState = current.state || current, freshAt = this.now(), modelWaitSeconds = (freshAt - observedAt) / 1000;
        if (decision.action !== 'stop' && freshState.video?.id !== observedState.video.id) {
          if (!readyVideo(freshState) || freshState.video.paused !== false) throw recoverable('模型等待后作品已变化，但新作品尚未就绪或已暂停，未执行旧决策。', 'post-model-not-ready');
          this.save({ lastDecision: null, usage: result.usage });
          this.onEvent({ type: 'watch.decision-discarded', action: decision.action, reasonCode: 'observed-video-changed', expectedVideoId: observedState.video.id, currentVideoId: freshState.video.id, message: '作品已变化，放弃旧画面的决策并重新观察当前作品。' });
          continue;
        }
        let gapTrusted = false, waited = null;
        if (freshState.video?.id === observedState.video.id && modelWaitSeconds >= 0 && modelWaitSeconds <= 30) {
          if (modelWaitSeconds === 0) gapTrusted = freshState.video.time === observedState.video.time && freshState.video.duration === observedState.video.duration && freshState.video.paused === false && observedState.video.paused === false && freshState.video.readyState >= 2;
          else {
            try {
              waited = this.viewing(evidenceId, observation, current, observedAt, `watch:${this.runId}:model-wait:${randomUUID()}`);
              gapTrusted = waited?.accepted === true || waited?.reason === 'stalled' && freshState.video.paused === false && observedState.video.paused === false;
            } catch (error) {
              if (!['PERSONA_EVIDENCE', 'PERSONA_ARGUMENT'].includes(error.code)) throw error;
              this.onEvent({ type: 'watch.learning_skipped', message: '模型等待期间的播放状态不可用于学习，本次没有补记观看或快划偏好。' });
            }
          }
        }
        this.save({ lastDecision: decision, usage: result.usage }); this.onEvent({ type: 'watch.decision', decision, usage: result.usage });
        if (decision.action === 'stop') break;
        let learned = false;
        if (decision.action === 'skip') {
          const switchStartedAt = this.now();
          current = await this.executeSwitch('douyin_next', observedState.video.id);
          if (current?.staleObservation || current?.reasonCode === 'observed-video-changed') {
            const latest = current.state;
            if (current.changed !== false || current.staleObservation !== true || current.reasonCode !== 'observed-video-changed' || current.expectedVideoId !== observedState.video.id || !readyVideo(latest) || latest.video.id === observedState.video.id || latest.video.paused !== false) throw recoverable('换片前作品变化的回执无法核对，未继续操作或学习。', 'stale-receipt-mismatch');
            this.onEvent({ type: 'watch.decision-discarded', action: 'skip', reasonCode: 'observed-video-changed', expectedVideoId: observedState.video.id, currentVideoId: latest.video.id, message: '输入前作品已变化，未执行换片，重新观察当前作品。' });
            continue;
          }
          current = await this.skipLivePreviews(current);
          if (current.changed === false || !readyVideo(current.state || current) || (current.state || current).video.id === observedState.video.id) {
            const reasonCode = current.reasonCode || (!readyVideo(current.state || current) ? 'autonomous-switch-not-ready' : (current.state || current).video.id === observedState.video.id ? 'autonomous-switch-same-id' : 'autonomous-switch-changed-false');
            this.recordSwitchFailure('douyin_next',{...current,before:current.before||observedState.video,reasonCode},{startedAt:switchStartedAt,expectedVideoId:observedState.video.id,stage:'autonomous-verification'});
            throw recoverable('未确认切换到另一条就绪作品。', 'switch-not-confirmed');
          }
          if (gapTrusted && (viewing?.accepted === true || waited?.accepted === true)) learned = this.behavior(evidenceId, 'skip')?.accepted === true;
        } else if (decision.action === 'search') {
          const found = await this.execute('douyin_search', { query: decision.query });
          const first = (found.state || found).searchResults?.find(item => Number.isSafeInteger(item.index) && /^\d{10,30}$/.test(item.id || ''));
          if (!first) throw recoverable('搜索没有返回可核对的作品。', 'search-empty');
          // 同样按作品链接直达：不点卡片，避免把直播入口当成搜索结果打开。
          current = await this.execute('douyin_open_video', { url: `https://www.douyin.com/video/${first.id}` });
        } else if (decision.action === 'comment') {
          // 评论是附加动作：这里任何一步失败都只代表「这条不评」，绝不影响继续观看。
          if (freshState.video?.id !== observedState.video.id) this.skipComment('video-changed', '评论前作品已变化，本次不评论。');
          else if (this.commentSuspended) this.skipComment('suspended', '本次运行已暂停生成评论，继续观看。');
          else {
            this.phase='comment-model';this.pendingRequests=1;this.save({phase:this.phase,pendingRequests:1});let generated=null;
            try {
              this.reserveRequest();
              generated=await this.commentAgent.generate({ observation, signal: this.abort.signal, decisionProvider: this.decisionProvider });
            } catch (error) {
              // 预算或轮次用尽是真的上限，必须上抛；其余生成失败只当本次不评论。
              if (error?.watchStatus || this.abort?.signal.aborted) throw error;
              // 2026-11-22：内容不合规时带着拒绝原因自动改写一次，而不是直接放弃这条评论。
              if (isCommentContentRejection(error)) {
                try {
                  this.reserveRequest();
                  generated = await this.commentAgent.generate({ observation, signal: this.abort.signal, decisionProvider: this.decisionProvider, retry: { rule: error.rule || 'unknown', message: error.message } });
                  this.recordCommentEvent('rewritten', '评论未过发布前校验，已自动改写一次。', { rejectedRule: error.rule || 'unknown' });
                } catch (retryError) {
                  if (retryError?.watchStatus || this.abort?.signal.aborted) throw retryError;
                  const contentRejected = isCommentContentRejection(retryError);
                  if (contentRejected) {
                    this.commentRejectStreak = (this.commentRejectStreak || 0) + 1;
                    this.skipComment(retryError.rule || 'unknown', redact(retryError.message || String(retryError), [this.config.apiKey]), { afterRewrite: true, consecutive: this.commentRejectStreak });
                    if (this.commentRejectStreak >= WATCH_LIMITS.maxCommentRejections) {
                      this.commentSuspended = true;
                      this.onEvent({ type: 'watch.comment-suspended', consecutive: this.commentRejectStreak, message: '连续多条评论不合规，本次运行暂停评论，继续观看。' });
                    }
                  } else this.skipComment('generate-failed', redact(retryError.message || String(retryError), [this.config.apiKey]), { afterRewrite: true });
                }
              } else this.skipComment('generate-failed', redact(error.message || String(error), [this.config.apiKey]));
            } finally { this.pendingRequests=0;this.phase='waiting';this.save({phase:this.phase,pendingRequests:0}); }
            this.assertAllowed();
            if (generated?.text !== null && generated?.text !== undefined) {
              let delivery = null, rejected = null, deliveryError = null;
              try {
                delivery = await this.getCommentService().comment({ evidenceId, videoId: observedState.video.id, text: generated.text }, { signal: this.abort.signal, watchRunId: this.runId });
              } catch (error) {
                if (error?.watchStatus || this.abort?.signal.aborted) throw error;
                if (isCommentContentRejection(error)) rejected = error; else deliveryError = error;
              }
              if (rejected) {
                this.commentRejectStreak = (this.commentRejectStreak || 0) + 1;
                this.skipComment(rejected.rule || 'unknown', rejected.message, { consecutive: this.commentRejectStreak });
                // 连续不合规说明模型这段时间产不出合规评论：暂停评论、观看照常，而不是停播。
                if (this.commentRejectStreak >= WATCH_LIMITS.maxCommentRejections) {
                  this.commentSuspended = true;
                  this.onEvent({ type: 'watch.comment-suspended', consecutive: this.commentRejectStreak, message: '连续多条评论不合规，本次运行暂停评论，继续观看。' });
                }
              } else if (deliveryError) {
                this.skipComment('delivery-rejected', redact(deliveryError.message || String(deliveryError), [this.config.apiKey]));
              } else {
                this.onEvent({ type: 'watch.comment', delivery, usage: generated.usage });
                // 发布结果无法确认时只保证不再重复评论这一条，不影响继续看下一条。
                if (delivery?.deliveryUncertain) this.skipComment('delivery-uncertain', '评论发布结果未确认，请在抖音核对；本次继续观看，不重复评论这条。');
                else if (delivery?.confirmed !== true) this.skipComment('not-confirmed', delivery?.reason || '没有确认公开评论发布成功。');
                else this.commentRejectStreak = 0;
              }
            }
          }
        } else if (decision.action === 'share') {
          learned=await this.shareDecision(decision,{evidenceId,videoId:observedState.video.id});
        } else if (decision.action === 'stay') {
          const stayBefore = current, beforeState = freshState;
          if (beforeState.video?.id !== observedState.video.id || beforeState.video.paused !== false) throw recoverable('停留前作品或播放状态已变化，没有学习本次停留。', 'stay-state-changed');
          const stayStartedAt = freshAt;
          this.phase='waiting';this.save({phase:this.phase,pendingRequests:0});await this.delayImpl(decision.seconds * 1000, this.abort.signal); this.assertAllowed();
          current = await this.execute('douyin_status');
          const afterState = current.state || current;
          if (afterState.video?.id !== beforeState.video.id || afterState.video.paused !== false) throw recoverable('停留期间作品或播放状态已变化，没有学习本次停留。', 'stay-state-changed');
          const stayed = this.viewing(evidenceId, stayBefore, current, stayStartedAt, `watch:${this.runId}:stay-view:${randomUUID()}`);
          if (stayed?.accepted === true) learned = this.behavior(evidenceId, 'stay')?.accepted === true;
        }
        if (learned && decision.topics.length) this.personaMemory.updateAgentInterests({ evidenceId, topics: decision.topics, reflection: decision.reflection }, { source: this.source });
        if (['share', 'comment'].includes(decision.action)) current = await this.execute('douyin_status');
        } catch (error) {
          // 单条视频级别的问题只作废这一条，换下一条继续；轮次上限、运行锁、页面需要人工仍原样上抛。
          if (!isRecoverable(error) || this.abort?.signal.aborted) throw error;
          current = await this.recoverAfterSkip(current, error);
        }
      }
    } catch (error) {
      const reason = this.abort?.signal.aborted ? this.abort.signal.reason || error : error;
      status = reason.watchStatus || 'failed'; lastError = redact(reason.message || String(reason), [this.config.apiKey]);
    } finally {
      this.playbackClosed=true;this.pendingRequests=0;this.phase='idle';clearInterval(this.heartbeat); clearTimeout(this.deadline);
      try{this.videoLimits.settleWatching?.(this.source,{ownerId:this.runId});}catch{}
      try { if (this.worker()?.owned) await this.controller.pauseForLimits?.(); } catch (error) { status = 'failed'; lastError ||= redact(error.message, [this.config.apiKey]); }
      try { for(let attempt=0;;attempt++){try{if(this.worker()?.owned&&this.videoLimits.state().session?.id===this.sessionId)this.videoLimits.endSession?.({explicit:true,reason:'本次自动观看已结束，今日用量继续保留。'});break;}catch(error){if(error.code!=='VIDEO_CONTROL_BUSY'||attempt>=100)throw error;await delay(20);}} } catch(error) {status='failed';lastError ||= redact(error.message,[this.config.apiKey]);}
      try {
        for (let attempt = 0; ; attempt++) {
          try { this.control(() => { const worker = this.worker(); if (worker?.owned) { this.save({ status, lastError,phase:'idle',pendingRequests:0 }); fs.unlinkSync(this.files.lock); const request = read(this.files.stop, null); if (request?.runId === this.runId) fs.unlinkSync(this.files.stop); } }); break; }
          catch (error) { if (error.code !== 'WATCH_CONTROL_BUSY' || attempt >= 100) throw error; await delay(20); }
        }
      } catch (error) { status = 'failed'; lastError ||= error.message; }
      this.running = false; if (!this.worker()?.owned) this.runId = null;
      // 2026-12-20：观看结束（正常结束/额度用完/被停止）后把页面带回消息页，回复轮询不必等人工点「消息」。
      try {
        if (typeof this.controller.restoreChatPage === 'function') {
          const returned = await this.controller.restoreChatPage();
          this.onEvent({ type: 'watch.return_to_chat', ...returned });
        }
      } catch (error) { this.onEvent({ type: 'watch.return_to_chat_failed', message: redact(String(error?.message || error), [this.config.apiKey]).slice(0, 160) }); }
      try {
        if (!this.reportService && this.personaMemory.stateFile) this.reportService = new DailyReport({ personaMemory: this.personaMemory, now: this.now, stateDir: this.stateDir });
        for (const date of new Set([this.startedDate || day(this.now()), day(this.now())])) {
          const report = await this.reportService?.generate({ date, reason: 'watch-finished' });
          if (report) this.onEvent({ type: 'watch.report', report: { date: report.date, path: report.path, observedCount: report.observedCount } });
        }
      } catch (error) { this.onEvent({ type: 'watch.report_failed', message: error.message || String(error) }); }
      this.onEvent({ type: `watch.${status}`, message: lastError || '自主观看已停止。' });
    }
    return this.state();
  }
  async stop({ explicit = false } = {}) {
    if (!explicit) throw Object.assign(new Error('停止共享自主观看需要用户明确操作。'), { status: 403 });
    const worker = this.worker();
    if (worker?.owned) { this.abort?.abort(failure('用户停止自主观看。', 'stopped')); await this.completion; if (!this.running && this.worker()?.owned) this.control(() => { if (this.worker()?.owned) fs.unlinkSync(this.files.lock); }); }
    else if (worker?.alive) this.control(() => { const current = this.worker(); if (current?.runId === worker.runId) write(this.files.stop, { runId: worker.runId, requestedAt: this.now() }); });
    else if (worker) this.control(() => { if (this.worker()?.runId === worker.runId) { fs.unlinkSync(this.files.lock); write(this.files.state, { status: 'stopped', runId: worker.runId, sessionId: worker.sessionId, source: worker.source, phase: 'idle', pendingRequests: 0, lastError: '已清理退出进程的残留锁，预算继续保留。' }); } });
    return this.state();
  }
  async close() { if (this.worker()?.owned) { this.abort?.abort(failure('本入口已关闭。', 'stopped')); await this.completion; if (!this.running && this.worker()?.owned) this.control(() => { if (this.worker()?.owned) fs.unlinkSync(this.files.lock); }); } if (this.ownsShareService) await this.shareService.close(); if (this.ownsCommentService) await this.commentService.close(); }
}
