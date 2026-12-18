/**
 * 好友分享视频观察完成后的「异步后处理」钩子。
 *
 * 只做三件事，全部在线程之外、不阻塞回复、不写 prompt/wiki、不触发任何外发：
 *   1. 复用 observeMessage 已经采到的视频帧（不重新抽帧、不再消耗观看模型请求）；
 *   2. 调 dsh-video-lite CLI 只读 OCR 落 raw（零模型调用、零 Token）；
 *   3. enqueueCandidate 写 raw/video-candidates/<videoId>.json（status: candidate）。
 *
 * 预算：调用前读取插件现有 VideoLimits 的每日状态合成 budgetGate；不允许时不跑 OCR、不入队。
 * 开关：环境变量 VIDEO_LITE_HOOK=0 可整体关闭；VIDEO_LITE_DIR / VIDEO_LITE_PYTHON 可覆盖路径。
 * 任何失败只写一条 chat-events 日志，绝不影响回复主链路。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { resolveNodeExecutable } from './runtime-paths.mjs';

const HOME = os.homedir();
const DEFAULT_DIR = path.join(HOME, 'Documents', 'deepseek-harness', 'default-workspace', 'dsh-video-lite');
const DEFAULT_PYTHON = path.join(HOME, 'AppData', 'Local', 'Programs', 'Python', 'Python311', 'python.exe');
const MIME_EXT = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp' };

export function videoLiteConfig(env = process.env) {
  const dir = env.VIDEO_LITE_DIR || DEFAULT_DIR;
  return {
    enabled: String(env.VIDEO_LITE_HOOK ?? '1') !== '0',
    dir,
    cli: env.VIDEO_LITE_CLI || path.join(dir, 'cli.mjs'),
    hook: env.VIDEO_LITE_HOOK_MODULE || path.join(dir, 'lib', 'async-hook.mjs'),
    python: env.VIDEO_LITE_PYTHON || DEFAULT_PYTHON,
    timeoutMs: Math.max(5_000, Number(env.VIDEO_LITE_HOOK_TIMEOUT_MS) || 60_000),
    maxFrames: Math.max(1, Math.min(16, Number(env.VIDEO_LITE_HOOK_MAX_FRAMES) || 16)),
  };
}

/** 只保留本次作品真实采样到的视频帧（跳过卡片封面帧：它没有 time/videoId）。 */
export function pickVideoFrames(frames, videoId, maxFrames = 16) {
  const list = Array.isArray(frames) ? frames : [];
  const out = [];
  for (const frame of list) {
    if (!frame || typeof frame.data !== 'string' || !frame.data) continue;
    const mime = String(frame.mimeType || '').toLowerCase();
    if (!MIME_EXT[mime]) continue;
    if (!videoId || String(frame.videoId ?? '') !== String(videoId)) continue;
    if (!Number.isFinite(frame.time)) continue;
    out.push({ data: frame.data, mimeType: mime, time: frame.time });
    if (out.length >= maxFrames) break;
  }
  return out;
}

/** 读取插件现有每日观看/请求预算，合成 hook 约定里的 budgetGate。保守：读不到状态就当不允许。 */
export function computeBudgetGate(videoLimits) {
  if (!videoLimits || typeof videoLimits.state !== 'function') return { allowed: true };
  try {
    const state = videoLimits.state();
    if (!state || typeof state !== 'object') return { allowed: false, reason: 'BUDGET_STATE_UNAVAILABLE' };
    const remainingRequests = state.daily?.remainingRequests;
    const remainingSeconds = state.daily?.remainingSeconds;
    const exhausted = state.allowed === false
      || (typeof remainingRequests === 'number' && remainingRequests <= 0)
      || (typeof remainingSeconds === 'number' && remainingSeconds <= 0);
    return exhausted
      ? { allowed: false, reason: String(state.reason || state.reasonCode || 'BUDGET_EXHAUSTED').slice(0, 120) }
      : { allowed: true };
  } catch {
    return { allowed: false, reason: 'BUDGET_STATE_UNAVAILABLE' };
  }
}

function spawnOnce(command, args, { env, cwd, timeoutMs }) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timer = null;
    let child;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(result);
    };
    try {
      child = spawn(command, args, { env, cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      finish({ code: -1, stdout: '', stderr: String(error?.message ?? error), error: 'SPAWN_FAILED' });
      return;
    }
    timer = setTimeout(() => {
      try { child.kill(); } catch { /* 已退出 */ }
      finish({ code: -2, stdout, stderr, error: 'TIMEOUT' });
    }, Math.max(1_000, timeoutMs));
    timer.unref?.();
    child.stdout?.on('data', (chunk) => { if (stdout.length < 2_000_000) stdout += String(chunk); });
    child.stderr?.on('data', (chunk) => { if (stderr.length < 20_000) stderr += String(chunk); });
    child.on('error', (error) => finish({ code: -1, stdout, stderr, error: String(error?.message ?? error) }));
    child.on('close', (code) => finish({ code: typeof code === 'number' ? code : -1, stdout, stderr }));
  });
}

function cleanMessage(text) {
  return String(text ?? '').replace(/\r?\n/g, ' ').slice(0, 200);
}

/**
 * 真正执行后处理（异步调用；不要在 observe 主路径里 await）。
 * 返回给日志用的摘要，不含任何绝对路径。
 */
export async function processVideoFrames(service, payload, cfg = videoLiteConfig(), budgetGate = computeBudgetGate(service?.videoLimits)) {
  const started = Date.now();
  const frames = pickVideoFrames(payload.frames, payload.videoId, cfg.maxFrames);
  const base = { recipientId: payload.recipientId ?? null, messageId: payload.messageId ?? null, videoId: payload.videoId ?? null };
  if (budgetGate?.allowed === false) return { ...base, queued: false, skipped: 'BUDGET_EXHAUSTED', detail: budgetGate.reason ?? null };
  if (!frames.length) return { ...base, queued: false, skipped: 'NO_VIDEO_FRAMES' };
  if (!service?.stateDir) return { ...base, queued: false, skipped: 'NO_STATE_DIR' };

  const rawDir = path.join(service.stateDir, 'video-lite');
  const tmpBase = path.join(rawDir, 'tmp');
  fs.mkdirSync(tmpBase, { recursive: true });
  const tmpDir = fs.mkdtempSync(path.join(tmpBase, 'job-'));
  let exitCode = null;
  let parsed = null;
  let stderrText = '';
  try {
    const files = [];
    for (const [index, frame] of frames.entries()) {
      const ext = MIME_EXT[frame.mimeType] || '.jpg';
      const file = path.join(tmpDir, `frame_${String(index + 1).padStart(2, '0')}${ext}`);
      fs.writeFileSync(file, Buffer.from(frame.data, 'base64'));
      files.push(file);
    }
    const meta = {
      videoId: payload.videoId,
      messageId: payload.messageId ?? null,
      recipientId: payload.recipientId ?? null,
      author: payload.author ?? null,
      title: payload.title ?? null,
      link: payload.url ?? payload.link ?? null,
      frames: frames.map((frame) => ({ t: frame.time })),
      scope: payload.scope ?? null,
      playbackProgressSeconds: payload.observation?.playbackProgressSeconds ?? null,
      fullVideoObserved: payload.observation?.fullVideoObserved === true || payload.watchOutcome?.fullVideoObserved === true,
      segments: payload.observation?.segments ?? null,
      durationSec: payload.totalDurationSec ?? null,
    };
    const metaFile = path.join(tmpDir, 'meta.json');
    fs.writeFileSync(metaFile, JSON.stringify(meta, null, 2), 'utf8');

    const env = {
      ...process.env,
      VIDEO_LITE_PYTHON: cfg.python,
      VIDEO_LITE_DATA_DIR: path.join(tmpBase, 'data'),
    };
    const nodeExe = resolveNodeExecutable();
    const result = await spawnOnce(nodeExe, [
      cfg.cli,
      '--observe-images', files.join(','),
      '--observe-meta', metaFile,
      '--raw-dir', rawDir,
      '--allowed-root', tmpDir,
      '--json',
    ], { env, cwd: cfg.dir, timeoutMs: cfg.timeoutMs });
    exitCode = result.code;
    stderrText = result.stderr || '';
    if (result.error) return { ...base, queued: false, skipped: result.error === 'TIMEOUT' ? 'HOOK_TIMEOUT' : 'HOOK_SPAWN_FAILED', detail: cleanMessage(result.error), elapsedMs: Date.now() - started };
    try {
      const text = String(result.stdout || '').trim();
      const start = text.indexOf('{');
      parsed = start >= 0 ? JSON.parse(text.slice(start)) : null;
    } catch { parsed = null; }
    if (!parsed?.ok) {
      return { ...base, queued: false, skipped: 'CLI_FAILED', exitCode, detail: cleanMessage(stderrText || result.stdout), elapsedMs: Date.now() - started };
    }
    const hook = await import(`${pathToFileURL(cfg.hook).href}?v=${fs.statSync(cfg.hook).mtimeMs}`);
    const queued = hook.enqueueCandidate(rawDir, parsed, { budgetGate });
    return {
      ...base,
      queued: queued.queued === true,
      duplicate: queued.duplicate === true,
      reason: queued.reason ?? null,
      candidatePath: queued.path ?? null,
      framesUsed: parsed.framesUsed ?? frames.length,
      evidenceLevel: parsed.evidenceLevel ?? null,
      ocrOk: parsed.ocr?.ok === true,
      ocrChars: typeof parsed.ocr?.text === 'string' ? parsed.ocr.text.length : 0,
      warningCount: Array.isArray(parsed.warnings) ? parsed.warnings.length : 0,
      exitCode,
      elapsedMs: Date.now() - started,
    };
  } catch (error) {
    return { ...base, queued: false, skipped: 'HOOK_ERROR', detail: cleanMessage(error?.message ?? error), elapsedMs: Date.now() - started };
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* 临时目录清理失败不影响结果 */ }
  }
}

/**
 * 在 observeMessage 完成后的调用点调用：只做轻量判断 + setImmediate，立刻返回，不 await 任何 IO。
 * 返回 { scheduled, frames, reason } 便于单测断言，不用于阻塞。
 */
export function scheduleVideoPostprocess(service, payload, cfg = videoLiteConfig()) {
  const tags = { recipientId: payload?.recipientId ?? null, messageId: payload?.messageId ?? null, videoId: payload?.videoId ?? null };
  try {
    if (!cfg.enabled) return { scheduled: false, reason: 'DISABLED' };
    const frames = pickVideoFrames(payload?.frames, payload?.videoId, cfg.maxFrames);
    if (!frames.length) {
      service?.log?.('video.lite.skipped', { ...tags, reason: 'NO_VIDEO_FRAMES' });
      return { scheduled: false, reason: 'NO_VIDEO_FRAMES' };
    }
    const budgetGate = computeBudgetGate(service?.videoLimits);
    if (budgetGate.allowed === false) {
      service?.log?.('video.lite.skipped', { ...tags, reason: 'BUDGET_EXHAUSTED', detail: budgetGate.reason ?? null });
      return { scheduled: false, reason: 'BUDGET_EXHAUSTED' };
    }
    setImmediate(() => {
      processVideoFrames(service, payload, cfg, budgetGate).then((summary) => {
        service?.log?.(summary.skipped ? 'video.lite.skipped' : 'video.lite.queued', summary);
      }).catch((error) => {
        service?.log?.('video.lite.failed', { ...tags, message: cleanMessage(error?.message ?? error) });
      });
    });
    return { scheduled: true, frames: frames.length };
  } catch (error) {
    try { service?.log?.('video.lite.failed', { ...tags, message: cleanMessage(error?.message ?? error) }); } catch { /* 日志失败不影响主链路 */ }
    return { scheduled: false, reason: 'HOOK_ERROR' };
  }
}
