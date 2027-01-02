import { TOOL_DEFINITIONS, validateToolArguments } from './tool-definitions.mjs?v=21';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveRuntimePaths } from './runtime-paths.mjs';
import { createNativeWatchDecision } from './native-watch-decision.mjs';
import { prepareVideoFrames } from './video-storyboard.mjs';
import { createNativeSparkGreeting } from './native-spark-greeting.mjs?v=10';
import { bindNativePersonaContext } from './native-persona-context.mjs';
import { createNativeSettingsRoute } from './native-settings.mjs?v=23';
import { NativeModelSettings } from './native-model-settings.mjs?v=10';
import { bindNativeSettingsRoutes } from './native-settings-transport.mjs?v=18';
import { randomUUID } from 'node:crypto';
import { ScheduledWatch } from './scheduled-watch.mjs';
import { startWatchdog } from './watchdog.mjs?v=3';
import { dispatchAlerts, pickAlertAgent, readAlertConfig } from './watchdog-alerts.mjs?v=2';
import { FriendInteractions } from './friend-interactions.mjs';
import { ReplyDaemon } from './reply-daemon.mjs';
import { UsageLedger } from './usage-ledger.mjs?v=2';
import { DiagnosticsService } from './diagnostics.mjs?v=19';
import { WatchOptions } from './watch-options.mjs';
import { createShutdownBudget, formatShutdownReport } from './service/shutdown-budget.mjs';
import { installExitTrace, staleExitCode, ownCleanupExitCode, EXIT_TRACE_FILE } from './service/exit-trace.mjs';
import { ensureRelocatedState } from './service/state-relocation.mjs';
import { beginRun, finishRun, describeUncleanRun, RUN_MARKER_FILE } from './service/run-marker.mjs';

export const name = 'douyin-browser';
export const inject = ['tools'];

const IMAGE_MIME_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);
const CANONICAL_BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

// 原生 ToolRuntime 接收领域 JSON 值，再由 output.render 生成模型上下文。
// 图片必须保存成 DSH attachment ref；MCP 的 base64 图片块不能直接用于这里。
export const NATIVE_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    tool: { type: 'string' },
    result: { type: 'object', additionalProperties: true },
    images: { type: 'array', items: { type: 'object', additionalProperties: true } },
    imageStatus: { type: 'string' },
  },
  required: ['tool', 'result', 'images', 'imageStatus'],
};

function optionalService(ctx, service) {
  try { return ctx?.get?.(service); } catch { return undefined; }
}

function decodeFrames(frames) {
  return frames.map((frame) => {
    if (!frame || !IMAGE_MIME_TYPES.has(frame.mimeType) || typeof frame.data !== 'string' || frame.data.length === 0 || !CANONICAL_BASE64.test(frame.data)) throw new Error('画面不是支持的图片格式或有效 base64。');
    const data = Buffer.from(frame.data, 'base64');
    if (data.toString('base64') !== frame.data) throw new Error('画面数据不是规范 base64。');
    return { data, mediaType: frame.mimeType };
  });
}

async function projectFrames(ctx, exec, frames) {
  if (frames.length === 0) return { images: [], imageStatus: '本次操作没有采集画面。' };
  try {
    const decoded = decodeFrames(frames);
    const attachments = optionalService(ctx, 'attachments');
    const llm = optionalService(ctx, 'llm');
    if (typeof attachments?.saveImages !== 'function') throw new Error('当前 DSH 未挂载图片附件存储。');
    const route = exec.agent?.session?.requestHeader?.()?.config;
    const provider = route?.provider ?? exec.agent?.options?.provider;
    const model = route?.model ?? exec.agent?.options?.model;
    if (!provider || !model || typeof llm?.resolveModelInfo !== 'function') throw new Error('无法核实当前 DSH 模型的图像输入能力。');
    let info;
    try { info = await llm.resolveModelInfo(provider, model, exec.signal); }
    catch { throw new Error('无法核实当前 DSH 模型的图像输入能力。'); }
    if (!info?.inputModalities?.includes('image')) throw new Error(`当前模型 ${model} 未声明支持图像输入。`);
    exec.signal?.throwIfAborted();
    let images;
    try { images = await attachments.saveImages(decoded); }
    catch { throw new Error('DSH 图片附件存储未接收本次画面。'); }
    if (!Array.isArray(images) || images.length !== frames.length || images.some((ref) => !ref?.attachmentId)) throw new Error('DSH 图片附件存储返回了不完整的引用。');
    return { images, imageStatus: `已向模型提供 ${images.length} 张画面。` };
  } catch (error) {
    if (exec.signal?.aborted) throw error;
    return { images: [], imageStatus: `画面未送入模型：${error instanceof Error ? error.message : String(error)} 仍可读取播放状态和可见文字。` };
  }
}

function frameAdmission(result, frames) {
  const state = result.state ?? result;
  const protectedScreen = result.loginRequired === true || result.verificationRequired === true
    || state.loginRequired === true || state.verificationRequired === true;
  if (protectedScreen || frames.some((frame) => frame?.sensitive === true)) {
    return { frames: [], imageStatus: '登录或验证画面未送入模型，请在专用浏览器窗口完成操作。' };
  }
  return { frames };
}

function renderNativeValue(_args, value) {
  const content = [{ type: 'text', text: JSON.stringify({ tool: value.tool, ...value.result, imageStatus: value.imageStatus }, null, 2) }];
  for (const attachment of value.images) content.push({ type: 'image', attachment });
  return content;
}

function nativeParameters(schema) {
  // 当前 DSH 的 schema 子集不接收长度、正则或数值边界；执行时仍由统一验证器检查。
  return {
    ...schema,
    properties: Object.fromEntries(Object.entries(schema.properties).map(([key, field]) => {
      const { minLength, maxLength, minimum, maximum, pattern, ...supported } = field;
      return [key, supported];
    })),
  };
}

export function createNativeToolDefinitions({ ctx, getController, getWatch, getSpark, getDiagnostics, attachPersona }) {
  return TOOL_DEFINITIONS.map((definition) => ({
    ...definition,
    parameters: nativeParameters(definition.parameters),
    timeoutMs: 90000,
    output: { schema: NATIVE_OUTPUT_SCHEMA, render: renderNativeValue },
    async execute(args, exec = {}) {
      validateToolArguments(definition, args);
      exec.signal?.throwIfAborted();
      attachPersona?.(exec.agent);
      const controller = await getController();
      let result;
      if (getDiagnostics && definition.name.startsWith('douyin_diagnostics')) {
        const diagnostics = await getDiagnostics();
        result = definition.name === 'douyin_diagnostics' ? await diagnostics.run() : await diagnostics.repair(args, { signal: exec.signal });
      } else if (getSpark && definition.name.startsWith('douyin_spark_')) {
        const spark = await getSpark(exec, definition.name === 'douyin_spark_start');
        if (definition.name === 'douyin_spark_start') result = await spark.start({ schedule: true, explicit: true });
        else if (definition.name === 'douyin_spark_stop') result = await spark.stop({ explicit: true });
        else result = spark.state();
      } else if (getWatch && definition.name.startsWith('douyin_watch_')) {
        const watch=await getWatch(exec,definition.name==='douyin_watch_start');
        if(definition.name==='douyin_watch_start') result=await watch.start({startSession:false,maxRequests:args.maxRequests??30},{explicit:true});
        else if(definition.name==='douyin_watch_stop') result=await watch.stop({explicit:true});
        else result=watch.state();
      } else {
        // douyin_chat_start 也走这里；DSH 下没有 apiKey，必须在这条路径注入 replyProvider，
        // 否则会报「没有找到 DeepSeek API Key。」并白白消耗一次性启动令牌。
        if (definition.name === 'douyin_chat_start') {
          try {
            const chat = await controller.getChatService();
            if (chat && typeof chat.setReplyProvider === 'function' && !chat.running && !chat.starting && !chat.busy) {
              chat.setReplyProvider(createNativeWatchDecision({ llm: optionalService(ctx, 'llm'), attachments: optionalService(ctx, 'attachments'), agent: exec.agent, maxTokens: 512 }));
              const routeModel = exec.agent?.session?.requestHeader?.()?.config?.model;
              if (routeModel) chat.agent.config.model = routeModel;
            }
          } catch { /* 注入失败时仍交给控制器报告可读错误 */ }
        }
        result = await controller.execute(definition.name, args, { signal: exec.signal });
      }
      if (!result || typeof result !== 'object' || Array.isArray(result)) throw new Error('浏览器控制器未返回 JSON 对象。');
      if (result.ok === false && !definition.name.startsWith('douyin_diagnostics')) throw new Error(typeof result.error === 'string' ? result.error : result.error?.message ?? '抖音工具执行失败。');
      const { frames = [], ...state } = result;
      if (!Array.isArray(frames)) throw new Error('浏览器控制器返回的 frames 不是数组。');
      const admitted = frameAdmission(result, frames);
      const packed=prepareVideoFrames(admitted.frames,{signal:exec.signal});
      const projected = admitted.imageStatus
        ? { images: [], imageStatus: admitted.imageStatus }
        : await projectFrames(ctx, exec, packed.frames);
      // 持久日志与对话只保留画面概要和 attachment ref，避免把 base64 写进文本。
      const publicResult = JSON.parse(JSON.stringify({ ...state, ...(admitted.frames.length ? { frames: admitted.frames.map((frame) => ({ mimeType: frame?.mimeType ?? 'unknown', time:frame.time,videoId:frame.videoId, bytes: typeof frame?.data === 'string' ? Buffer.byteLength(frame.data, 'base64') : 0 })) } : {}) }));
      return { tool: definition.name, result: {...publicResult,...(packed.manifest.status==='storyboard'?{storyboard:packed.manifest,storyboardNote:packed.summary}:{})}, ...projected };
    },
  }));
}

// 原生命令由人类界面直接分派，不进入模型或视频工具执行链。
export function createNativeLaunchCommand({ getController, lifetimeSignal } = {}) {
  return {
    name: 'douyin-open',
    description: '打开抖音专用窗口，不开始或延长刷视频轮次',
    recordInput: false,
    async handler({ rawInput, attachments, signal }) {
      if (rawInput.trim() || attachments.length) return { kind: 'error', text: '/douyin-open 不接收参数或附件。' };
      const signals = [signal, lifetimeSignal].filter(Boolean);
      const currentSignal = signals.length ? AbortSignal.any(signals) : undefined;
      currentSignal?.throwIfAborted();
      const controller = await getController();
      currentSignal?.throwIfAborted();
      const result = await controller.openBrowser({ signal: currentSignal });
      currentSignal?.throwIfAborted();
      if (result?.opened !== true) return { kind: 'error', text: '未确认抖音专用窗口已打开，请稍后重试。' };
      return { kind: 'success', text: typeof result.message === 'string' && result.message.length <= 1000 ? result.message : '已打开抖音专用窗口，未开始或延长刷视频轮次。' };
    },
  };
}

export async function apply(ctx, config = {}) {
  // 2026-12-15 审计：状态（水位/许可/发送收据/日志）不能再放插件安装目录。
  // 首次启动时在解析任何路径之前做一次原子迁移到 ~/.dsh/douyin-browser/state，
  // 旧 state 原样保留，位置记录写进 runtime-location.json；失败就继续用旧目录，不影响启动。
  let relocation = null;
  try {
    relocation = ensureRelocatedState();
    if (relocation.status === 'migrated') console.warn(`[douyin] 状态目录已迁移到 ${relocation.stateDir}（原目录 ${relocation.from} 保留）`);
    else if (relocation.status === 'failed' || relocation.status === 'target-exists') console.warn(`[douyin] 状态目录未迁移（${relocation.status}）：${relocation.error || relocation.target || ''}`);
  } catch (error) { console.warn('[douyin] 状态目录迁移检查失败，继续使用原目录：', error?.message || String(error)); }
  let controllerPromise;
  let controllerRef = null;
  let watchPromise;
  let disposed = false;
  // 退出码取证：只在卸载和进程退出时各写一行，用来分清「退出码是会话期间就被置上的」
  // 还是「关闭过程中才变 1」。见 service/exit-trace.mjs 顶部的说明。
  const runtimePaths = (() => { try { return resolveRuntimePaths(); } catch { return null; } })();
  const exitTrace = (() => {
    try { return installExitTrace({ file: path.join(runtimePaths.stateDir, EXIT_TRACE_FILE) }); }
    catch { return { write() {} }; }
  })();
  // 起点基线：记下插件挂载时的退出码，后面才能判断它是"一开始就非零"还是"中途被置上的"。
  exitTrace.write({ phase: 'plugin.apply', exitCode: process.exitCode });
  // 这次启动之前，上一个进程有没有走到收尾？被 Windows 判未响应强杀时不会有 teardown，
  // 水位就停在死之前那一刻——标记文件是唯一能事后说清这件事的证据。
  const runMarker = (() => {
    try { return beginRun({ file: path.join(runtimePaths.stateDir, RUN_MARKER_FILE) }); }
    catch (error) { return { unclean: false, code: 'MARKER_UNAVAILABLE', message: String(error?.message || error), previous: null }; }
  })();
  const uncleanPreviousRun = describeUncleanRun(runMarker);
  if (uncleanPreviousRun) exitTrace.write({ phase: 'run.previous_unclean', exitCode: process.exitCode, detail: uncleanPreviousRun.message });
  const modelSettings = new NativeModelSettings({ getLlm: () => optionalService(ctx, 'llm') });
  const settingsSessionId = `douyin-settings:${randomUUID()}`;
  const settingsExec = (starting = false) => {
    const route = modelSettings.state();
    if (starting && !route.configured) throw Object.assign(new Error('请先在刷抖音设置页选择 DSH 提供商和模型。'), { status: 400 });
    return { agent: { options: { provider: route.provider, model: route.model }, session: { id: settingsSessionId } } };
  };
  const getController = () => {
    if (disposed) throw new Error('抖音插件已卸载。');
    // 调度器复用延迟创建的控制器；只有实际观看或已许可回复需要浏览器。
    controllerPromise ??= import('./core.mjs?v=48')
      .then(({ BrowserController }) => (controllerRef = new BrowserController({ ...config, source: 'dsh', personaMemory: sharedPersona })))
      .catch((error) => { controllerPromise = undefined; controllerRef = null; throw error; });
    return controllerPromise;
  };
  const {PersonaMemory}=await import('./persona-memory.mjs?v=10');
  const sharedPersona=new PersonaMemory();
  const personaBinding=bindNativePersonaContext(ctx,{workspacePaths:[path.dirname(resolveRuntimePaths().memoryDir),path.dirname(fileURLToPath(import.meta.url))],getPersonaMemory:()=>{
    // 提示词读取不触发浏览器或模型，按每次生成时的文件内容刷新。
    return sharedPersona;
  }});
  const getWatch=async(exec,starting)=>{
    if (!watchPromise) watchPromise=Promise.all([getController(),import('./autonomous-watch.mjs?v=23')]).then(async ([controller,{AutonomousWatch}])=>{
      if(starting) sharedPersona.initialize({importLegacy:false});
      const route=exec.agent?.session?.requestHeader?.()?.config ?? exec.agent?.options ?? {};
      return new AutonomousWatch({controller,videoLimits:controller.limits(),personaMemory:sharedPersona,commentService:await controller.getComments(),reportService:await controller.getReport(),source:'dsh',config:{apiKey:'',baseUrl:'https://api.deepseek.com',model:route.model||'deepseek-flash'},...(starting?{decisionProvider:createNativeWatchDecision({llm:optionalService(ctx,'llm'),attachments:optionalService(ctx,'attachments'),agent:exec.agent})}:{})});
    }).catch(error=>{watchPromise=undefined;throw error;});
    const watch=await watchPromise;
    if(starting) {
      if(watch.state().worker?.alive) throw new Error('已有自主观看在运行，请先停止。');
      const route = exec.agent?.session?.requestHeader?.()?.config ?? exec.agent?.options ?? {};
      watch.config.model = route.model || 'deepseek-flash';
      watch.agent.config.model = watch.config.model;
      watch.decisionProvider=createNativeWatchDecision({llm:optionalService(ctx,'llm'),attachments:optionalService(ctx,'attachments'),agent:exec.agent});
      sharedPersona.initialize({importLegacy:false});
    }
    return watch;
  };
  const getSpark = async (exec, starting) => {
    if(starting)throw new Error('自动续火花功能已移除。');
    const spark = await (await getController()).getSparkService();
    if (spark.agent) { spark.agent.usageLedger = new UsageLedger({ stateDir: (await getController()).limits().stateDir }); spark.agent.source = 'dsh'; if (starting) spark.agent.config.model = (exec.agent?.session?.requestHeader?.()?.config ?? exec.agent?.options ?? {}).model || 'deepseek-flash'; }
    if (starting && !spark.running && !spark.starting && !spark.busy) spark.setGreetingProvider(createNativeSparkGreeting({ llm: optionalService(ctx, 'llm'), agent: exec.agent }));
    return spark;
  };
  const watchSchedule = new ScheduledWatch({ source:'dsh', getVideoLimits: async () => (await getController()).limits(), getWatchState: async () => (await getWatch(settingsExec(),false)).state(), stopWatch:async()=> (await getWatch(settingsExec(),false)).stop({explicit:true}), startRound: async ({signal}) => { const watch=await getWatch(settingsExec(true),true); signal.throwIfAborted(); return watch.start({startSession:true},{explicit:true}); } });
  const startReplyChat=async(chat,{signal}={})=>{chat.agent.config.model=modelSettings.state().model;chat.setReplyProvider(request=>{chat.agent.config.model=modelSettings.state().model;return createNativeWatchDecision({llm:optionalService(ctx,'llm'),attachments:optionalService(ctx,'attachments'),agent:settingsExec(true).agent,maxTokens:512})(request);});return chat.start({schedule:true,signal});};
  const friendInteractions=new FriendInteractions({getChat:async()=>(await getController()).getChatService(),getShare:async()=>(await getWatch(settingsExec(),false)).getShareService(),getSpark:async()=>(await getController()).getSparkService(),modelReady:()=>modelSettings.state().configured,startChat:startReplyChat});
  // 2026-12-15 第四轮：回复轮询由独立守护按 reply 总开关 + chat-policy.enabled 自动恢复，
  // 不要求好友互动总开关，也不消耗任何人工令牌；模型调用 douyin_chat_start 仍单独要令牌。
  const replyDaemon=new ReplyDaemon({getChat:async()=>(await getController()).getChatService(),modelReady:()=>modelSettings.state().configured,startChat:startReplyChat,prepareChat:options=>friendInteractions.prepareChat(options)});
  let diagnostics;
  const getDiagnostics = async () => {
    if (diagnostics) return diagnostics;
    const controller = await getController(), stateDir = controller.limits().stateDir;
    return diagnostics ??= new DiagnosticsService({ source: 'dsh', controller, modeService: await controller.getWatchMode(),
      videoLimits: controller.limits(), modelConfigured: () => modelSettings.state().configured,
      watchService: () => getWatch(settingsExec(), false), watchSchedule,
      usageLedger: new UsageLedger({ stateDir }), optionsService: new WatchOptions({ stateDir }),
      paths: { ...resolveRuntimePaths(), stateDir },
      settingsTransport: () => ({ webServer: typeof optionalService(ctx, 'webServer')?.register === 'function', connectionFetch: typeof optionalService(ctx, 'connection')?.fetch?.register === 'function' }),
      interactionStates: async () => ({ chat: (await controller.getChatService()).state(), spark: (await controller.getSparkService()).state(), comments: (await controller.getComments()).state() }),
      // F2：评论控件可识别性。动态导入 + 复用同一个 controller，避免为自检另起浏览器或队列。
      // 只读：不导航、不输入、不点击（见 comment-browser.inspectCommentComposerForDiagnostics）。
      commentComposer: async () => { const { inspectCommentComposerForDiagnostics } = await import('./comment-browser.mjs?v=22'); return inspectCommentComposerForDiagnostics(controller); },
    });
  };
  const definitions = createNativeToolDefinitions({ ctx, getController, getWatch, getSpark, getDiagnostics, attachPersona:personaBinding.attach });
  const disposers = [];
  const launchLifetime = new AbortController();
  let commandFiber, settingsFiber, cleanupPromise, cleanupFailed = false;
  let watchdogHandle = null;
  const teardown = () => cleanupPromise ??= (async () => {
    disposed = true;
    // 先把此刻的退出码记下来。宿主关闭收尾那句 process.exit() 不带参数，会沿用 process.exitCode。
    // 2026-12-15 审计：这里不再无条件把任何非零退出码归零 —— 会话期间别人置上的退出码不能被我们掩掉；
    // 只有卸载收尾里本插件自己的清理错误（从干净变非零）才由下面 finally 处理并记轨迹。
    const beforeExitCode = process.exitCode;
    const stale = staleExitCode(process.exitCode);
    exitTrace.write({ phase: 'teardown.start', exitCode: process.exitCode, detail: stale === undefined ? '' : `非零退出码 ${stale} 在卸载前已存在` });
    // 卸载期间任何入口的中止都只放行、不关专用浏览器（好友互动、自动观看、续火花各有自己的 abort）。
    // 控制器已经建好就把标记同步置上，下面的 abort 才看不到「关浏览器」这条老路。
    if (controllerRef) controllerRef.detaching = true;
    // 整个卸载共用一份预算（默认 3 秒）。宿主退出时 Windows 5 秒就判「未响应」并强杀，
    // 强杀会让正在写的状态文件停在半截，下次启动报文件损坏。超时只放弃等待，不抛错：
    // 后续步骤照做，最后把超时清单写 stderr 供事后对时间线。
    const shutdown = createShutdownBudget();
    // 收尾绝不抛错：宿主那边 dispose 一旦 reject，退出码会变成 1，
    // Electron 外壳就把它当「后端异常退出」弹窗，看起来和卡死一样。宁可只打一行日志。
    try {
      await shutdown.step('plugin.reply-daemon', () => replyDaemon.close(), 400);
      await shutdown.step('plugin.friends', () => friendInteractions.close(), 600);
      await shutdown.step('plugin.watch-schedule', () => watchSchedule.close(), 500);
      await shutdown.step('plugin.watchdog', () => watchdogHandle?.stop?.(), 200);
      // abort 的监听方是同步跑的，谁在里面抛一下就会把这个 await 链带崩，单独兜住。
      try { launchLifetime.abort(new Error('抖音打开命令已卸载。')); } catch (error) { console.warn('[douyin] 中止打开命令时出错：', error?.message || String(error)); }
      await shutdown.step('plugin.command', () => commandFiber?.dispose(), 300);
      await shutdown.step('plugin.settings', () => settingsFiber?.dispose(), 300);
      try { personaBinding.close(); } catch (error) { console.warn('[douyin] 关闭人格绑定失败：', error?.message || String(error)); }
      let sharedState = null;
      if (watchPromise) {
        const state = await shutdown.step('plugin.watch-state', () => watchPromise.then(watch => watch.state()), 400);
        sharedState = state.outcome === 'done' ? state.value ?? null : null;
        await shutdown.step('plugin.watch-close', () => watchPromise.then(watch => watch.close()), 600);
      }
      for (const dispose of disposers.reverse()) {
        try { dispose?.(); } catch (error) { console.warn('[douyin] 注销工具失败：', error?.message || String(error)); }
      }
      // keepBrowser：卸载/退出只放开连接，专用 Edge 与页面留给下次启动复用，
      // 否则每次关 DSH 都陪葬一个浏览器，下次启动的第一次读取必然撞「页面已关闭」。
      if (controllerPromise) await shutdown.step('plugin.controller', () => controllerPromise.then((controller) => { if (sharedState?.worker?.alive && !sharedState.owned && sharedState.worker.source === 'dsh') controller.limitsEnabled = false; return controller.close?.({ budget: shutdown, keepBrowser: true }); }), 1500);
    } catch (error) {
      cleanupFailed = true;
      console.warn('[douyin] 卸载收尾未完成：', error?.message || String(error));
    } finally {
      const report = shutdown.report();
      if (report.timedOut.length) console.warn(formatShutdownReport(report));
      // 只有卸载收尾期间由本插件清理步骤置上的非零退出码才归零（见 service/exit-trace.mjs）。
      const ownFailure = ownCleanupExitCode({ before: beforeExitCode, after: process.exitCode, cleanupFailed: cleanupFailed || report.timedOut.length > 0 });
      if (ownFailure !== undefined) {
        process.exitCode = 0;
        exitTrace.write({ phase: 'teardown.own_cleanup_exit_code', exitCode: 0, detail: `插件清理错误 ${ownFailure}，已归零` });
      }
      exitTrace.write({ phase: 'teardown.done', exitCode: process.exitCode, detail: report.timedOut.length ? formatShutdownReport(report) : 'ok' });
      // 只有全部步骤都在预算内收完才敢写 clean：有步骤被放弃说明水位可能只落了一半，
      // 下一次启动重扫一轮比假装干净安全。
      try { finishRun({ file: path.join(runtimePaths.stateDir, RUN_MARKER_FILE), reason: report.timedOut.length ? `teardown-timeout:${report.timedOut.map(item => item.step).join(',')}` : 'teardown', clean: report.timedOut.length === 0 }); }
      catch { /* 标记写不进去只影响下次是否重扫，不影响本次退出 */ }
    }
  })();
  try {
    for (const tool of definitions) disposers.push(ctx.tools.register(tool));
    if (typeof ctx.inject === 'function') {
      // commands 只作为子作用域依赖；缺少该服务时仍注册完整视频工具目录。
      commandFiber = ctx.inject(['commands'], commandCtx => {
        const dependencyLifetime = new AbortController();
        commandCtx.effect(() => () => dependencyLifetime.abort(new Error('原生命令服务已卸载。')));
        commandCtx.commands.register(createNativeLaunchCommand({ getController, lifetimeSignal: AbortSignal.any([launchLifetime.signal, dependencyLifetime.signal]) }));
      });
      if (optionalService(ctx, 'commands')) await commandFiber.await();
      settingsFiber = bindNativeSettingsRoutes(ctx, () => createNativeSettingsRoute({
          getController, modelSettings, watchSchedule, getDiagnostics, getFriends:async()=>friendInteractions,
          getComments: async () => (await getController()).getComments(),
          getReport: async () => (await getController()).getReport(),
          getSpark: async () => (await getController()).getSparkService(),
          getShare: async () => (await getWatch(settingsExec(), false)).getShareService(),
          getChat: async () => (await getController()).getChatService(),
          getMedia: async () => (await getController()).getMediaAdapter(),
          getWatch: async () => getWatch(settingsExec(), false),
          getMode: async () => (await getController()).getWatchMode(),
          configureMode: async input => {
            const controller = await getController(), mode = await controller.getWatchMode();
            const saved = mode.configure(input, { explicit: true });
            const application = await controller.applyWatchMode({ minimize: saved.silent });
            return { ...mode.state(), application };
          },
          startWatch: async input => {
            const watch = await getWatch(settingsExec(true), true);
            const result = watch.start({ ...input, startSession: false }, { explicit: true });
            (await getController()).applyWatchMode({ minimize: true }).catch(() => {});
            return result;
          },
          startSpark: async () => (await getSpark(settingsExec(true), true)).start({ schedule: true, explicit: true }),
          startChat: async () => startReplyChat(await (await getController()).getChatService()),
        }));
      await settingsFiber.ready();
    } else {
      const commands = optionalService(ctx, 'commands');
      if (commands) disposers.push(commands.register(createNativeLaunchCommand({ getController, lifetimeSignal: launchLifetime.signal })));
    }
    // 2026-12-25：会话质量看门狗（只读规则 + 日报 + 实时异常上报给 Agent 接管）。DOUYIN_WATCHDOG=off 可关闭；DOUYIN_WATCHDOG_ALERT=off 只关上报。
    if (String(process.env.DOUYIN_WATCHDOG ?? '').toLowerCase() !== 'off' && runtimePaths?.stateDir) {
      try {
        const wdStateDir = runtimePaths.stateDir;
        let alertChain = Promise.resolve();
        const logWatchdog = (event, payload) => { try { ctx.logger?.info?.(`[douyin-watchdog] ${event} ${JSON.stringify(payload)}`); } catch { /* 日志失败不影响 */ } };
        const sendAlertToAgent = async ({ message, stateDir }) => {
          // 2026-12-25：告警投递到独立的 DSH 自动化任务（schedule.submit），在它自己的后台会话里核查/接管，
          // 不再 followup 当前 live 主会话，避免把看门狗报告刷进用户正在聊的窗口。
          const scheduleSvc = optionalService(ctx, 'schedule');
          const cfg = readAlertConfig(stateDir);
          const taskId = cfg.automationTaskId;
          const debug = {
            at: new Date().toISOString(), mode: 'automation-task', taskId: taskId || null,
            submitAvailable: typeof scheduleSvc?.submit === 'function', messageLength: message.length,
          };
          try {
            fs.mkdirSync(path.join(stateDir, 'watchdog'), { recursive: true });
            fs.writeFileSync(path.join(stateDir, 'watchdog', 'agent-notify-debug.json'), JSON.stringify(debug, null, 2));
          } catch { /* 调试文件写不进不影响上报 */ }
          if (!taskId) return { ok: false, error: '未配置自动化任务：state/watchdog/agent-alert-config.json 缺 automationTaskId' };
          if (typeof scheduleSvc?.submit !== 'function') return { ok: false, error: 'schedule 服务不可用（ctx.get("schedule").submit 缺失），无法投递自动化任务' };
          try { await scheduleSvc.submit(taskId, { text: message }); }
          catch (error) { return { ok: false, error: 'schedule.submit 失败：' + (error?.message || String(error)) }; }
          return { ok: true, agentId: 'schedule:' + taskId, mode: 'automation-task' };
        };
        const onWatchdogReport = (result) => {
          alertChain = alertChain
            .then(() => dispatchAlerts({ stateDir: wdStateDir, report: result.report, send: sendAlertToAgent, logger: logWatchdog }))
            .then((outcome) => {
              if (outcome?.sent || outcome?.reason === 'send-failed' || outcome?.reason === 'rate-limited') {
                logWatchdog('watchdog.alert.' + String(outcome.reason).replace('-', '_'), { sent: outcome.sent, count: (outcome.due || []).length, agentId: outcome.agentId || null, error: outcome.error || null });
              }
              return outcome;
            })
            .catch((error) => { logWatchdog('watchdog.alert.error', { message: error?.message || String(error) }); });
          return alertChain;
        };
        // 2026-12-25：关闭实时 fs.watch，改为插件在后台每 5 分钟巡检一次；专用浏览器关闭时不巡检、不上报，
        // 由 watchSchedule/replyDaemon 保持插件进程生命周期，浏览器恢复后自动续上。
        watchdogHandle = startWatchdog({ stateDir: wdStateDir, onReport: onWatchdogReport, logger: logWatchdog, requireBrowser: true, watch: false, intervalMs: 5 * 60_000, pollMs: 5 * 60_000, initialDelayMs: 5_000 });
      } catch (error) { console.warn('[douyin] WatchDog 启动失败：', error?.message || String(error)); }
    }
    watchSchedule.start();
    void friendInteractions.start();
    void replyDaemon.start();
    ctx.effect?.(() => teardown);
  } catch (error) { try { await teardown(); } catch { /* 收尾失败不盖住真正的原因。 */ } throw error; }
}

export default { name, inject, apply };
