// ============================================================
// 评论分享卡片（「分享 @某人 的评论」+「来自视频」）识别（2026-12-18）
//
// 现场：阿瓦达啃大瓜 20:41 分享「@米酒米酒 的评论：刷个抖音感觉丢了一百块」，
// 来源视频《武汉还是太全面了！…》，紧跟着说「你看一下这个视频」。
// 旧解析只认 MessageItemShareAwemecontainer，这张卡落到 unsupported → unknown，
// 模型只看到「未识别的消息附件」，回复「这个附件我这边打不开」。
//
// 这组测试锁四件事：
//   C1 真实 DOM + 消息 _parsedContent：读出评论原文/评论人/来源视频标题与作品 ID；
//   C2 只拿到 DOM 或 itemId 非法时：仍能读评论原文，但不拿不可信的作品 ID 去打开；
//   C3 给模型看的投影必须带 comment，且不泄露资源地址/链接等内部字段；
//   C4 「你看一下这个视频」属于明确要求看，同批或下一轮追问都能触达深读。
// ============================================================
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { chatMessageSummary } from '../chat-message.mjs';
import { sharedCardGuard } from '../chat-agent.mjs';
import { asksAboutMedia, sharedViewRequested, ChatService } from '../chat-service.mjs';
import { readConversationDom } from '../chat-browser.mjs';

const VIDEO_ID = '7717207188528003186';
const COMMENT_ID = '7719399837049439025';
const COMMENT_TEXT = '刷个抖音感觉丢了一百块';
const COMMENT_AUTHOR = '米酒米酒';
const VIDEO_TITLE = '武汉还是太全面了！这才是真的代金券 醉得意也开始玩花活了\n#武汉 #武汉美食  #武汉同城 #武汉代金券#醉得意';

const cardMessage = (extra = {}) => ({
  id: 'msg:' + 'a'.repeat(64), sender: 'incoming', kind: 'video', text: '',
  media: {
    type: 'shared-work', shareKind: 'comment', videoId: VIDEO_ID, url: 'https://www.douyin.com/video/' + VIDEO_ID,
    title: VIDEO_TITLE, author: null, commentAuthor: COMMENT_AUTHOR, commentText: COMMENT_TEXT, commentId: COMMENT_ID,
    isPhotoGallery: false, requiresVisual: true, understandingScope: 'comment-share-card-cover-and-metadata',
    publicUrlSource: 'rendered-comment-share-item-id', identityConflict: false, canResolveByOpeningCard: true,
    ...extra,
  },
});

const DOM = `<!doctype html><html><body style="margin:0">
<div data-e2e="im-dialog" class="StackLayoutpagespageRoot" data-conversation-type="direct" style="width:800px;height:600px">
  <div class="StackLayoutStackChatHeaderuser" data-e2e="chat-header" data-conversation-id="0:1:111:222" data-conversation-type="direct" style="height:40px;width:800px">
    <div class="StackLayoutStackChatHeadertitle">阿瓦达啃大瓜</div>
    <a href="/user/MS4wLjABAAAA_test">主页</a>
  </div>
  <div class="messageMessageListlist" data-e2e="message-list" style="display:flex;flex-direction:column;width:800px;height:400px">
    <div class="messageMessageBoxmessageBox messageMessageBoxstackLayout" data-message-id="7720623326264460859" style="width:800px;height:200px">
      <div class="MessageBoxTimetimeLayout">20:41</div>
      <div class="messageMessageBoxmessageBody">
        <div class="messageMessageBoxselectableRow">
          <div class="messageMessageBoxcontentBox messageMessageBoxstackLayout">
            <div data-e2e="msg-item-content" class="MessageBoxContentactiveClickArea MessageBoxContentstackLayout" data-message-id="7720623326264460859">
              <div class="MessageItemCommentSharecontainer">
                <div class="MessageItemCommentSharecard">
                  <div class="MessageItemCommentSharecommentSection">
                    <div class="MessageItemCommentSharecommentTitle" title="分享 @米酒米酒 的评论">
                      <span class="MessageItemCommentSharetitleStatic">分享 @</span><span class="MessageItemCommentSharetitleName">米酒米酒</span><span class="MessageItemCommentSharetitleStatic"> 的评论</span>
                    </div>
                    <div class="MessageItemCommentSharecommentText"><span class="MessageItemCommentSharecommentTextInner"><span class="TextMessageTextpureText">刷个抖音感觉丢了一百块</span></span></div>
                  </div>
                  <div class="MessageItemCommentShareawemeSection">
                    <div class="MessageItemCommentShareawemeCoverWrapper"><img alt="[视频封面]" class="MessageItemCommentShareawemeCover" src="https://p3-pc-sign.douyinpic.com/cover.jpeg"></div>
                    <div class="MessageItemCommentShareawemeMeta">
                      <div class="MessageItemCommentSharefromText">来自视频</div>
                      <div class="MessageItemCommentShareawemeTitle">武汉还是太全面了！这才是真的代金券 醉得意也开始玩花活了
#武汉 #武汉美食  #武汉同城 #武汉代金券#醉得意</div>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>
</div></body></html>`;

const EDGE_PATHS = ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe'];
const edgePath = EDGE_PATHS.find(file => fs.existsSync(file));

async function withDomPage(html, attach, run, attachArg) {
  const { chromium } = await import('playwright-core');
  const browser = await chromium.launch({ executablePath: edgePath, headless: true, args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage();
    await page.setContent(html);
    if (attach) await page.evaluate(attach, attachArg);
    return await run(page);
  } finally {
    await browser.close().catch(() => {});
  }
}

const attachParsed = parsed => {
  const node = document.querySelector('[data-e2e="msg-item-content"]');
  node['__reactProps$domtest'] = { children: { props: { message: {
    conversationId: '0:1:111:222', serverId: '7720623326264460859', _parsedContent: parsed,
  } } } };
};

const parsedContent = {
  itemId: VIDEO_ID, aweme_title: VIDEO_TITLE, comment: COMMENT_TEXT, comment_id: COMMENT_ID,
  comment_user_name: COMMENT_AUTHOR, aweType: 10500,
};

test('C1 真实评论分享卡片 DOM + _parsedContent：读出评论原文与来源视频', { skip: !edgePath && '未找到本地 Edge，跳过真实 DOM 解析测试' }, async () => {
  const result = await withDomPage(DOM, attachParsed, page => page.evaluate(readConversationDom, { allowWeak: true }), parsedContent);
  assert.equal(result.identityConflict, false);
  assert.equal(result.displayName, '阿瓦达啃大瓜');
  assert.equal(result.messages.length, 1);
  const message = result.messages[0];
  assert.equal(message.direction, 'incoming');
  assert.equal(message.kind, 'video');
  assert.equal(message.text, '', '卡片不是普通文本消息');
  assert.equal(message.media.type, 'shared-work');
  assert.equal(message.media.shareKind, 'comment');
  assert.equal(message.media.videoId, VIDEO_ID);
  assert.equal(message.media.url, 'https://www.douyin.com/video/' + VIDEO_ID);
  assert.equal(message.media.commentAuthor, COMMENT_AUTHOR);
  assert.equal(message.media.commentText, COMMENT_TEXT);
  assert.equal(message.media.commentId, COMMENT_ID);
  assert.match(message.media.title, /武汉还是太全面了/);
  assert.equal(message.media.identityConflict, false);
  assert.equal(message.media.canResolveByOpeningCard, true);
  assert.equal(message.media.understandingScope, 'comment-share-card-cover-and-metadata');
});

test('C2 没有 _parsedContent 时只取 DOM 文案，不拿不可信的作品 ID 打开视频', { skip: !edgePath && '未找到本地 Edge，跳过真实 DOM 解析测试' }, async () => {
  const result = await withDomPage(DOM, null, page => page.evaluate(readConversationDom, { allowWeak: true }));
  const message = result.messages[0];
  assert.equal(message.kind, 'video');
  assert.equal(message.media.type, 'shared-work');
  assert.equal(message.media.shareKind, 'comment');
  assert.equal(message.media.videoId, null);
  assert.equal(message.media.url, null);
  assert.equal(message.media.commentAuthor, COMMENT_AUTHOR);
  assert.equal(message.media.commentText, COMMENT_TEXT);
  assert.match(message.media.title, /武汉还是太全面了/);
  assert.equal(message.media.identityConflict, false);
});

test('C2b _parsedContent.itemId 非数字时标记身份冲突，不采用作品 ID', { skip: !edgePath && '未找到本地 Edge，跳过真实 DOM 解析测试' }, async () => {
  const result = await withDomPage(DOM, attachParsed, page => page.evaluate(readConversationDom, { allowWeak: true }), { ...parsedContent, itemId: 'https://evil.example/video/1' });
  const message = result.messages[0];
  assert.equal(message.media.videoId, null);
  assert.equal(message.media.url, null);
  assert.equal(message.media.identityConflict, true);
  assert.equal(message.media.canResolveByOpeningCard, false);
  assert.equal(message.media.commentText, COMMENT_TEXT, '身份冲突不影响读取评论原文');
});

test('C3 给模型的消息投影带评论原话与作者，且不暴露资源地址/链接', () => {
  const summary = chatMessageSummary(cardMessage());
  assert.equal(summary.media.shareKind, 'comment');
  assert.deepEqual(summary.media.comment, { author: COMMENT_AUTHOR, text: COMMENT_TEXT });
  assert.equal(summary.media.type, 'shared-work');
  assert.match(summary.media.title, /武汉还是太全面了/);
  assert.equal('url' in summary.media, false);
  assert.equal('videoId' in summary.media, false);
  assert.equal('commentId' in summary.media, false);
  assert.equal('images' in summary.media, false);

  const long = chatMessageSummary(cardMessage({ commentText: '评'.repeat(900), commentAuthor: '名'.repeat(300) }));
  assert.equal(long.media.comment.text.length, 500);
  assert.equal(long.media.comment.author.length, 120);
});

test('C3b 只有评论原话没有评论人（或反之）也能投影；普通分享卡片不受影响', () => {
  const onlyText = chatMessageSummary(cardMessage({ commentAuthor: null }));
  assert.deepEqual(onlyText.media.comment, { text: COMMENT_TEXT });
  const plain = chatMessageSummary({ id: 'msg:x', sender: 'incoming', kind: 'video', text: '', media: { type: 'shared-work', videoId: VIDEO_ID, title: '标题' } });
  assert.equal('comment' in plain.media, false);
  assert.equal('shareKind' in plain.media, false);
});

test('C3c 画面证据边界：评论分享卡片允许顺着评论聊，但不许编造视频画面', () => {
  const commentGuard = sharedCardGuard({ messages: [cardMessage()], mediaObservations: [], ownShareNotes: [] });
  assert.match(commentGuard, /画面证据边界/);
  assert.match(commentGuard, /评论分享卡片/);
  assert.match(commentGuard, /评论不是视频画面证据/);
  const plainGuard = sharedCardGuard({ messages: [{ id: 'msg:p', sender: 'incoming', text: '', media: { type: 'shared-work', videoId: VIDEO_ID } }], mediaObservations: [], ownShareNotes: [] });
  assert.doesNotMatch(plainGuard, /评论分享卡片/);
});

test('C4 「你看一下这个视频」等明确要求看的措辞要命中', () => {
  for (const text of ['你看一下这个视频', '你看看这个视频', '帮我看看这个', '点进去看看', '你点进去看视频', '打开看看', '这个视频你看一下', '你瞅瞅这个视频', '看一下视频吧', '看下这个作品']) {
    assert.equal(asksAboutMedia(text), true, `该命中却没命中：${text}`);
  }
  for (const text of ['今天好累', '你说过这种你很喜欢', '怎么不回我信息', '视频啊', '我看了这个视频', '', '   ']) {
    assert.equal(asksAboutMedia(text), false, `不该命中却命中了：${text}`);
  }
});

test('C4b 同批卡片 + 「你看一下这个视频」也要算要求看；纯聊天不算', () => {
  const card = cardMessage();
  assert.equal(sharedViewRequested([card, { id: 'msg:t1', sender: 'incoming', text: '你看一下这个视频' }], card), true);
  assert.equal(sharedViewRequested([card, { id: 'msg:t2', sender: 'incoming', text: '今天好累' }], card), false);
  assert.equal(sharedViewRequested([card, { id: 'msg:t3', sender: 'outgoing', text: '你看一下这个视频' }], card), false, '自己说的不算');
  assert.equal(sharedViewRequested([{ id: 'msg:t4', sender: 'incoming', text: '看了吗' }], { id: 'msg:t4', sender: 'incoming', text: '看了吗' }), true, '卡片自带文字时沿用原判定');
  assert.equal(sharedViewRequested(undefined, { text: '今天好累' }), false);
});

test('C4c 下一轮才说「你看一下这个视频」：卡片先记为待深读，追问时命中', () => {
  const svc = Object.create(ChatService.prototype);
  svc.stateDir = '';
  svc.persist = () => {};
  const mark = { pendingShare: { messageId: 'msg:card', videoId: VIDEO_ID, at: new Date().toISOString() } };
  const hit = svc.pendingShareFor(mark, [{ sender: 'incoming', text: '你看一下这个视频' }]);
  assert.equal(hit?.videoId, VIDEO_ID);
  assert.equal(svc.pendingShareFor(mark, [{ sender: 'incoming', text: '今天好累' }]), null);
});
