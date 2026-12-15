// tests/comment-read-guard.test.mjs —— douyin_comment_read 路径约束/返回值/静音守卫/额度（2026-12-15 审计）
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {
  COMMENT_READ_VERSION, resolveWikiRoot, writeRawComment, installMuteGuard, readPublicComments,
} from '../comment-read.mjs';

const VIDEO_ID = '7123456789012345678';

test('C1 知识库根目录只接受相对子目录：绝对路径、UNC、盘符、上跳全部拒绝', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'comment-read-wiki-'));
  const previous = process.env.DOUYIN_WIKI_ROOT;
  process.env.DOUYIN_WIKI_ROOT = base;
  try {
    assert.equal(resolveWikiRoot(undefined), path.resolve(base));
    assert.equal(resolveWikiRoot('sub/dir'), path.join(path.resolve(base), 'sub', 'dir'));
    for (const bad of ['C:\\Windows', 'c:/temp', '/etc/passwd', '\\\\server\\share\\x', '//server/share/x', '../outside', 'a/../../outside', '..']) {
      assert.throws(() => resolveWikiRoot(bad), /知识库/, `应拒绝 ${bad}`);
    }
    assert.throws(() => resolveWikiRoot('bad\u0000name'), /无效/);
  } finally {
    if (previous === undefined) delete process.env.DOUYIN_WIKI_ROOT; else process.env.DOUYIN_WIKI_ROOT = previous;
  }
});

test('C2 writeRawComment 把文件写在根目录内，只返回相对路径', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'comment-read-write-'));
  const previous = process.env.DOUYIN_WIKI_ROOT;
  process.env.DOUYIN_WIKI_ROOT = base;
  try {
    const result = writeRawComment({ root: 'sub', videoId: VIDEO_ID, data: { ok: true }, now: new Date('2026-12-15T04:00:00Z') });
    assert.deepEqual(Object.keys(result), ['relative']);
    assert.equal(result.relative, `raw/comments/2026/12/15/${VIDEO_ID}.json`);
    assert.equal(fs.existsSync(path.join(base, 'sub', ...result.relative.split('/'))), true);
  } finally {
    if (previous === undefined) delete process.env.DOUYIN_WIKI_ROOT; else process.env.DOUYIN_WIKI_ROOT = previous;
  }
});

test('C3 静音/暂停守卫：play() 被拦截、muted=true、autoplay=false、立即暂停', () => {
  let paused = 0, muted = null;
  const media = {
    get muted() { return muted; }, set muted(value) { muted = value; },
    autoplay: true,
    pause() { paused += 1; },
  };
  const context = {
    window: { HTMLMediaElement: { prototype: {} } },
    document: {
      readyState: 'complete',
      documentElement: {},
      querySelectorAll: () => [media],
      addEventListener() {},
    },
    MutationObserver: class { observe() {} },
    Promise,
  };
  vm.runInNewContext(`(${installMuteGuard.toString()})()`, context);
  assert.equal(typeof context.window.HTMLMediaElement.prototype.play, 'function');
  const result = context.window.HTMLMediaElement.prototype.play.call(media);
  assert.equal(typeof result.then, 'function', 'play() 返回已解决的 Promise，页面不会因自动播放推进');
  assert.equal(media.muted, true);
  assert.equal(media.autoplay, false);
  assert.ok(paused >= 1);
});

test('C4 读取公开评论前先注入守卫，再导航；返回值不含本机绝对目录或用户名', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'comment-read-flow-'));
  const previous = process.env.DOUYIN_WIKI_ROOT;
  process.env.DOUYIN_WIKI_ROOT = base;
  const order = [];
  const detailRows = [
    { text: '这个画面拍得真好', likes: '12' },
    { text: '加微了解详情', likes: '1' },
    { text: '这个画面拍得真好', likes: '3' },
    { text: 'x', likes: '' },
    { text: '评论区好热闹', likes: '5' },
  ];
  const page = {
    addInitScript: async (fn) => { order.push(['init', typeof fn]); },
    goto: async () => { order.push(['goto']); },
    url: () => `https://www.douyin.com/video/${VIDEO_ID}`,
    evaluate: async (fn) => (String(fn).includes('comment-item') ? { title: '测试作品', author: '作者甲', rows: detailRows } : undefined),
    waitForTimeout: async () => {},
    close: async () => { order.push(['close']); },
  };
  const browser = { contexts: () => [{ newPage: async () => page }] };
  try {
    const result = await readPublicComments({ browser, url: `https://www.douyin.com/video/${VIDEO_ID}`, limit: 10 });
    assert.equal(result.ok, true);
    assert.equal(result.videoId, VIDEO_ID);
    assert.equal(result.count, 2, '广告与重复评论被过滤');
    assert.deepEqual(order.map(item => item[0]), ['init', 'goto', 'close']);
    assert.equal(order[0][1], 'function');
    assert.match(result.rawPath, /^raw\/comments\/\d{4}\/\d{2}\/\d{2}\/7123456789012345678\.json$/);
    assert.equal('rawFile' in result, false);
    const serialized = JSON.stringify(result);
    assert.equal(serialized.includes(base), false, '不能暴露知识库绝对目录');
    assert.equal(serialized.includes(base.replace(/\\/g, '\\\\')), false);
    assert.equal(/[A-Za-z]:\\\\/.test(serialized), false, '不能暴露盘符路径');
    assert.equal(serialized.includes(os.userInfo().username), false, '不能暴露本机用户名');
    assert.equal(fs.existsSync(path.join(base, ...result.rawPath.split('/'))), true, '原始评论已写入知识库根目录内');
  } finally {
    if (previous === undefined) delete process.env.DOUYIN_WIKI_ROOT; else process.env.DOUYIN_WIKI_ROOT = previous;
  }
});

test('C5 传入越界 root 时在打开页面前就失败，不创建页面', async () => {
  let opened = 0;
  const browser = { contexts: () => [{ newPage: async () => { opened += 1; return {}; } }] };
  await assert.rejects(() => readPublicComments({ browser, url: `https://www.douyin.com/video/${VIDEO_ID}`, wikiRoot: 'C:\\Windows' }), /知识库/);
  await assert.rejects(() => readPublicComments({ browser, url: `https://www.douyin.com/video/${VIDEO_ID}`, wikiRoot: '\\\\server\\share' }), /知识库/);
  assert.equal(opened, 0);
  assert.equal(COMMENT_READ_VERSION, 'douyin-comment-read-v2');
});
