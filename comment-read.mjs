import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const COMMENT_READ_VERSION = 'douyin-comment-read-v1';
const VIDEO_ID_PATTERN = /^\d{6,32}$/;
const AD_PATTERN = /https?:\/\/|加微|加V|代购|刷单|私信我|下单|优惠|代理|返利|领券/i;

export function resolveWikiRoot(explicit) {
  const root = explicit || process.env.DOUYIN_WIKI_ROOT || path.join(os.homedir(), '.dsh', 'douyin-wiki');
  return path.resolve(String(root));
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
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const temporary = `${target}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  fs.renameSync(temporary, target);
  return { root: base, relative, absolute: target };
}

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
  const page = await context.newPage();
  try {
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
    let raw = null;
    let rawError = null;
    try {
      raw = writeRawComment({ root: wikiRoot, videoId: resolvedId, data, now });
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
      rawPath: raw ? raw.relative : null,
      rawFile: raw ? raw.absolute : null,
      rawWriteError: rawError,
      note: data.note,
      imageStatus: '文字工具，无画面。',
    };
  } finally {
    await page.close().catch(() => {});
  }
}
