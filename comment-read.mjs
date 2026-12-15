import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const COMMENT_READ_VERSION = 'douyin-comment-read-v2';
const VIDEO_ID_PATTERN = /^\d{6,32}$/;
const AD_PATTERN = /https?:\/\/|加微|加V|代购|刷单|私信我|下单|优惠|代理|返利|领券/i;

// 知识库根目录只认环境变量或默认位置；模型传来的 root 只能是根目录内的相对子目录。
// 2026-12-15 审计修复：原来 explicit 直接被 path.resolve 接受，模型可以传绝对路径或 UNC 路径，
// 把原始评论写到任意磁盘位置（并借返回值把本机用户名/绝对目录带回去）。
const defaultWikiRoot = () => process.env.DOUYIN_WIKI_ROOT || path.join(os.homedir(), '.dsh', 'douyin-wiki');

export function resolveWikiRoot(explicit) {
  const base = path.resolve(String(defaultWikiRoot()));
  if (explicit === undefined || explicit === null || explicit === '') return base;
  if (typeof explicit !== 'string' || explicit.length > 200 || /[\u0000-\u001f\u007f]/.test(explicit)) throw new Error('知识库子目录参数无效。');
  const raw = explicit.trim();
  if (!raw) return base;
  // 绝对路径、UNC（\\server\share、//server/share）与盘符路径一律拒绝。
  if (path.isAbsolute(raw) || raw.startsWith('\\') || raw.startsWith('/') || /^[A-Za-z]:/.test(raw)) {
    throw new Error('知识库根目录固定，不接受绝对路径或 UNC 路径。');
  }
  const relative = path.normalize(raw);
  if (relative === '.' || relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('知识库子目录必须位于知识库根目录之内。');
  const target = path.resolve(base, relative);
  if (target !== base && !target.startsWith(base + path.sep)) throw new Error('知识库子目录必须位于知识库根目录之内。');
  return target;
}

export function extractVideoId(value) {
  const text = String(value || '');
  const match = /\/video\/(\d{6,32})/.exec(text) || /^(\d{6,32})$/.exec(text.trim());
  return match ? match[1] : null;
}

export function rawCommentRelativePath(videoId, now = new Date()) {
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
  const [year, month, date] = day.split('-');
  return ['raw', 'comments', year, month, date, `${videoId}.json`].join('/');
}

export function writeRawComment({ root, videoId, data, now = new Date() }) {
  const base = resolveWikiRoot(root);
  const relative = rawCommentRelativePath(videoId, now);
  const target = path.join(base, ...relative.split('/'));
  if (!target.startsWith(base + path.sep)) throw new Error('写入位置越出知识库根目录。');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const temporary = `${target}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  fs.renameSync(temporary, target);
  // 只回报相对路径：绝对路径和知识库根目录不离开本机。
  return { relative };
}

// 导航前注入的静音/暂停守卫：拦截自动播放，避免把评论页当成一次"观看"。
// 作为独立函数传给 page.addInitScript，不能引用模块外层变量。
export function installMuteGuard() {
  const stop = (media) => {
    try {
      media.muted = true;
      media.autoplay = false;
      if (typeof media.pause === 'function') media.pause();
    } catch { /* 页面媒体元素只读或已移除 */ }
  };
  const scan = () => { try { document.querySelectorAll('video,audio').forEach(stop); } catch { /* 文档尚未就绪 */ } };
  try {
    const proto = window.HTMLMediaElement && window.HTMLMediaElement.prototype;
    if (proto) {
      Object.defineProperty(proto, 'play', {
        configurable: true,
        value: function play() { stop(this); return Promise.resolve(); },
      });
    }
  } catch { /* 改不了原型就靠下面的扫描兜底 */ }
  try {
    const start = () => {
      scan();
      const observer = new MutationObserver(() => scan());
      observer.observe(document.documentElement, { childList: true, subtree: true });
    };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
    else start();
    document.addEventListener('play', (event) => stop(event.target), true);
  } catch { /* 观察器失败不影响只读文本提取 */ }
}

export const MUTE_GUARD_SCRIPT = installMuteGuard;

async function settleComments(page) {
  for (let round = 0; round < 4; round += 1) {
    await page.evaluate(() => {
      const list = document.querySelector('[data-e2e="comment-list"], .comment-mainContent, [class*="comment-mainContent"]');
      if (list) list.scrollTop = list.scrollHeight;
      else window.scrollBy(0, Math.max(400, Math.floor(window.innerHeight * 0.8)));
    }).catch(() => {});
    await page.waitForTimeout(900);
  }
}

export async function readPublicComments({ browser, url, videoId, limit = 20, wikiRoot, signal, now = new Date() } = {}) {
  const context = browser?.contexts?.()[0];
  if (!context) throw new Error('专用浏览器尚未连接。');
  const requested = url || (videoId ? `https://www.douyin.com/video/${videoId}` : null);
  if (!requested) throw new Error('需要作品链接或作品ID。');
  const count = Number.isSafeInteger(limit) ? Math.max(1, Math.min(20, limit)) : 20;
  // 根目录先验证：传入非法路径时在打开页面前就失败，不留副作用。
  resolveWikiRoot(wikiRoot);
  const page = await context.newPage();
  try {
    // 关键：守卫必须在 goto 之前注入，否则页面已经开始自动播放。
    if (typeof page.addInitScript === 'function') await page.addInitScript(installMuteGuard);
    await page.goto(requested, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    signal?.throwIfAborted();
    const resolvedId = extractVideoId(page.url()) || extractVideoId(requested);
    if (!resolvedId) throw new Error('无法从页面确认作品ID。');
    await page.evaluate(() => document.querySelectorAll('video').forEach(video => { video.muted = true; video.pause(); })).catch(() => {});
    await page.waitForTimeout(4_000);
    await settleComments(page);
    const detail = await page.evaluate(() => {
      const title = String(document.title || '').replace(/\s*-\s*抖音\s*$/, '').trim();
      const author = (document.querySelector('[data-e2e="video-author-name"], .author-name')?.textContent || '').trim();
      const nodes = [...document.querySelectorAll('[data-e2e="comment-item"]')];
      const rows = nodes.map(item => ({
        text: String(item.querySelector('.FduGc_lz')?.innerText || '').replace(/\s+/g, ' ').replace(/作者回复过|置顶|展开\s*\d*|回复\s*$/g, '').trim(),
        likes: String(item.querySelector('[data-e2e="comment-item-like-count"], .like-count')?.innerText || '').trim(),
      }));
      return { title, author, rows };
    }).catch(() => ({ title: '', author: '', rows: [] }));
    const seen = new Set();
    const comments = [];
    for (const row of detail.rows) {
      const text = row.text;
      if (text.length < 2 || text.length > 200) continue;
      if (AD_PATTERN.test(text)) continue;
      if (seen.has(text)) continue;
      seen.add(text);
      comments.push({ text, likes: row.likes || null });
      if (comments.length >= count) break;
    }
    const data = {
      version: 1,
      protocol: COMMENT_READ_VERSION,
      videoId: resolvedId,
      url: `https://www.douyin.com/video/${resolvedId}`,
      title: detail.title,
      author: detail.author,
      capturedAt: now.toISOString(),
      scanned: detail.rows.length,
      returned: comments.length,
      comments,
      source: 'dsh-comment-read',
      note: '只读取公开评论区已渲染的文本；没有点赞、回复或修改，也不代表评论完整。',
    };
    let rawPath = null;
    let rawError = null;
    try {
      rawPath = writeRawComment({ root: wikiRoot, videoId: resolvedId, data, now }).relative;
    } catch (error) {
      rawError = error?.message || String(error);
    }
    return {
      ok: true,
      videoId: resolvedId,
      url: data.url,
      title: data.title,
      author: data.author,
      scanned: data.scanned,
      count: comments.length,
      comments,
      // 只回相对路径：不带本机用户名、盘符或绝对目录。
      rawPath,
      rawWriteError: rawError,
      note: data.note,
      imageStatus: '文字工具，无画面。',
    };
  } finally {
    await page.close().catch(() => {});
  }
}
