// ============================================================
// 收藏表情同步（douyin_chat_emoji_sync / douyin_chat_emoji_save）特征测试
//
// 链路：打开「收藏」页只读枚举 → 未入库的条目按顺序取图 → AI 看图写 remark
//       → 存进 state/collected-emoji-catalog.json → emojiCatalog() 合并进提示词
//       → 回复里 [[DY_EMOJI:id]] → sendEmojiMessage 走收藏页点击。
// 这里守住中间三段：工具 schema、目录合并与落盘、同步结果的映射与降级。
// 浏览器侧 DOM 采集不在这里跑，用桩替代。
// ============================================================
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { ChatService } from '../chat-service.mjs';
import { TOOL_DEFINITIONS, validateToolArguments } from '../tool-definitions.mjs';

const NEW_ID = '999999999';
const BASE_COLLECTED_ID = '255124319';

function workspace() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'emoji-sync-'));
  return { dir, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

// 只借原型：这些方法只读 stateDir 与 browser，构造整个 ChatService 会拉起大量与本功能无关的状态。
function service(dir, browser = {}) {
  const instance = Object.create(ChatService.prototype);
  instance.stateDir = dir;
  instance.browser = browser;
  return instance;
}

const definition = name => TOOL_DEFINITIONS.find(item => item.name === name);

test('[emoji-sync] E1 两个工具都已注册，同步无参数、保存只收 items 数组', () => {
  const sync = definition('douyin_chat_emoji_sync');
  const save = definition('douyin_chat_emoji_save');
  assert.ok(sync, '缺少 douyin_chat_emoji_sync');
  assert.ok(save, '缺少 douyin_chat_emoji_save');
  assert.deepEqual(sync.parameters.properties, {});
  assert.equal(save.parameters.properties.items.type, 'array');
  assert.equal(save.parameters.properties.items.maxItems, 50);
  assert.doesNotThrow(() => validateToolArguments(sync, {}));
  assert.doesNotThrow(() => validateToolArguments(save, { items: [{ id: NEW_ID, remark: '蓝色鲸鱼冒泡：轻松闲聊' }] }));
});

test('[emoji-sync] E2 保存参数校验：条数、id 形态、空备注、多余字段都被拒', () => {
  const save = definition('douyin_chat_emoji_save');
  const many = Array.from({ length: 51 }, (_, index) => ({ id: String(100000 + index), remark: '凑数' }));
  assert.throws(() => validateToolArguments(save, { items: many }), /1 到 50 条/);
  assert.throws(() => validateToolArguments(save, { items: [] }), /1 到 50 条/);
  assert.throws(() => validateToolArguments(save, { items: [{ id: 'abc123', remark: '不是纯数字' }] }), /纯数字 id/);
  assert.throws(() => validateToolArguments(save, { items: [{ id: NEW_ID, remark: '   ' }] }), /纯数字 id/);
  assert.throws(() => validateToolArguments(save, { items: [{ id: NEW_ID, remark: '正常', extra: 1 }] }), /只接受 id 和 remark/);
  assert.throws(() => validateToolArguments(save, { items: NEW_ID }), /类型错误/);
});

test('[emoji-sync] E3 保存是合并而不是覆盖：重复 id 更新、其余保留、超长备注截断', async () => {
  const { dir, cleanup } = workspace();
  try {
    const instance = service(dir);
    const first = await instance.saveCollectedEmojis([{ id: NEW_ID, remark: '圆胖小蓝鲸：开心' }]);
    assert.equal(first.saved, 1);
    const second = await instance.saveCollectedEmojis([
      { id: NEW_ID, remark: '圆胖小蓝鲸：改成压力大的场合' },
      { id: '888888888', remark: 'x'.repeat(400) },
    ]);
    assert.equal(second.saved, 2);
    assert.equal(second.total, 2, '两个条目应合并成两条，不能重复');
    assert.equal(second.skipped, 0);
    const stored = JSON.parse(fs.readFileSync(path.join(dir, 'collected-emoji-catalog.json'), 'utf8'));
    assert.equal(stored.length, 2);
    assert.equal(stored.find(item => item.id === NEW_ID).remark, '圆胖小蓝鲸：改成压力大的场合');
    assert.equal([...stored.find(item => item.id === '888888888').remark].length, 180, '超长备注应截到 180 字');
  } finally { cleanup(); }
});

test('[emoji-sync] E4 一条都无效时报错，且不留半份目录文件', async () => {
  const { dir, cleanup } = workspace();
  try {
    const instance = service(dir);
    await assert.rejects(() => instance.saveCollectedEmojis([{ id: 'abc', remark: '不是纯数字' }]), /没有有效的图标备注/);
    await assert.rejects(() => instance.saveCollectedEmojis({ id: NEW_ID }), /items 必须是数组/);
    assert.equal(fs.existsSync(path.join(dir, 'collected-emoji-catalog.json')), false);
  } finally { cleanup(); }
});

test('[emoji-sync] E5 目录文件损坏时按空目录处理，不把同步整条链路带崩', async () => {
  const { dir, cleanup } = workspace();
  try {
    fs.writeFileSync(path.join(dir, 'collected-emoji-catalog.json'), '{ 这不是 JSON');
    const instance = service(dir);
    assert.deepEqual(instance.readCollectedEmojiCatalog(), []);
    const saved = await instance.saveCollectedEmojis([{ id: NEW_ID, remark: '坏文件之后还能写' }]);
    assert.equal(saved.total, 1);
  } finally { cleanup(); }
});

test('[emoji-sync] E6 emojiCatalog 合并内置与收藏，同 id 时收藏备注覆盖内置', async () => {
  const { dir, cleanup } = workspace();
  try {
    const instance = service(dir);
    await instance.saveCollectedEmojis([
      { id: NEW_ID, remark: '新收藏：得意' },
      { id: BASE_COLLECTED_ID, remark: '覆盖后的备注：被球棒指着' },
    ]);
    const catalog = instance.emojiCatalog();
    assert.equal(catalog.find(item => item.id === NEW_ID).kind, 'collected');
    assert.equal(catalog.find(item => item.id === NEW_ID).remark, '新收藏：得意');
    assert.equal(catalog.find(item => item.id === BASE_COLLECTED_ID).remark, '覆盖后的备注：被球棒指着');
    assert.equal(catalog.filter(item => item.id === BASE_COLLECTED_ID).length, 1, '同 id 不能出现两条');
    assert.ok(catalog.some(item => item.kind === 'builtin'), '内置表情应保留');
  } finally { cleanup(); }
});

test('[emoji-sync] E7 关掉原生表情后整份目录为空，收藏表情不能绕过开关', async () => {
  const { dir, cleanup } = workspace();
  try {
    const instance = service(dir);
    await instance.saveCollectedEmojis([{ id: NEW_ID, remark: '已存的收藏' }]);
    fs.writeFileSync(path.join(dir, 'chat-emoji-policy.json'), JSON.stringify({ version: 1, enabled: false }));
    assert.deepEqual(instance.emojiCatalog(), []);
  } finally { cleanup(); }
});

test('[emoji-sync] E8 同步把 imageId 映射成 id，已入库的标 saved 且不再重复取图', async () => {
  const { dir, cleanup } = workspace();
  try {
    let seen = null;
    const instance = service(dir, {
      listCollectedEmojis: async options => {
        seen = options;
        return {
          items: [
            { imageId: NEW_ID, name: '鲸鱼顶火', src: 'https://p3-sign.douyinpic.com/a.jpg' },
            { imageId: BASE_COLLECTED_ID, name: '旧收藏', src: 'https://p3-sign.douyinpic.com/b.jpg' },
          ],
          frames: [{ mimeType: 'image/jpeg', data: 'AAAA' }],
        };
      },
    });
    const result = await instance.syncCollectedEmojis({});
    assert.equal(seen.maxImages, 4, '默认一次最多四张');
    assert.ok(seen.skipIds.includes(BASE_COLLECTED_ID), '已入库的 id 应交给浏览器侧跳过取图');
    assert.deepEqual(result.items.map(item => item.id), [NEW_ID, BASE_COLLECTED_ID]);
    assert.equal(result.items[0].saved, false);
    assert.equal(result.items[1].saved, true);
    assert.equal(result.pending, 1);
    assert.equal(result.frames.length, 1);
  } finally { cleanup(); }
});

test('[emoji-sync] E9 同步透传 frameIndex 与图片顺序说明，并提示还没取图的数量', async () => {
  const { dir, cleanup } = workspace();
  try {
    const instance = service(dir, {
      listCollectedEmojis: async () => ({
        items: [
          { imageId: '700001', name: '一号', src: 'https://p3-sign.douyinpic.com/1.jpg', frameIndex: 0 },
          { imageId: '700002', name: '二号', src: 'https://p3-sign.douyinpic.com/2.jpg' },
          { imageId: '700003', name: '三号', src: null, imageNote: '没取到图片：这一项没有图片地址。' },
        ],
        frames: [{ mimeType: 'image/png', data: 'BBBB' }],
      }),
    });
    const result = await instance.syncCollectedEmojis({});
    assert.equal(result.items[0].frameIndex, 0);
    assert.equal(result.items[2].imageNote, '没取到图片：这一项没有图片地址。');
    assert.match(result.imageNote, /frameIndex/, '要告诉模型图片按 frameIndex 对应');
    assert.match(result.nextNote, /还有 2 个新表情没取图/);
  } finally { cleanup(); }
});

test('[emoji-sync] E10 私信浏览器还没加载时给出可执行的错误，而不是空数组', async () => {
  const { dir, cleanup } = workspace();
  try {
    const instance = service(dir, {});
    await assert.rejects(() => instance.syncCollectedEmojis({}), /私信浏览器适配未就绪/);
  } finally { cleanup(); }
});
