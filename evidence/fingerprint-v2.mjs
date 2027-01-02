// ============================================================
// 证据层 · 指纹族（迭代 7 从 chat-message.mjs 原样抽出）
//
// 指纹只覆盖"消息内容本身"：展示时间不参与（会变）、DOM 选择器不参与（会变）、
// 分享卡片的异步封面不参与（加载中会变），但分享卡片的身份字段必须参与。
// 这一层的任何改动都直接等于"水位是否认得旧消息"，改前必须先动 tests/evidence.test.mjs。
//
// 2026-11-29：新增 messageContentEqual。图片/表情在两次读取之间可能从"未加载"
// （src 为空、imageMd5 缺失）变成"已加载"，严格指纹会因此变化。严格指纹保留给水位
// （对方换图必须能被发现），而"生成期间这条消息是否被改动"的核对改用宽松比较：
// 只要有一侧还处于未加载态，就只比较与图片内容无关的字段。
// 触发过的问题：19:44 收到图片后模型已生成回复，回读时图片加载完成、指纹变化，
// 被误判为"消息被改动"而暂停发送。
// ============================================================
import { createHash } from 'node:crypto';

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function mediaValue(media, { omitContent = false } = {}) {
  if (!media) return null;
  // 分享卡片的封面与资源引用是异步加载的，只把稳定身份算进指纹，避免正常加载被二次核对误判成“消息被改动”。
  if (media.type === 'shared-work') return {
    type: media.type, videoId: media.videoId, url: media.url, isPhotoGallery: media.isPhotoGallery,
    // 2026-12-25：评论分享卡片（分享 @某人 的评论）的 videoId/url/isPhotoGallery 全为空/相同，只有评论原话与评论者能区分。
    // 只补静态字段；title/author/封面是异步加载的，不进指纹，避免正常加载被误判成消息被改动。
    ...(media.shareKind === 'comment' || media.commentText || media.commentAuthor
      ? { shareKind: 'comment', commentAuthor: media.commentAuthor ?? null, commentText: media.commentText ?? null }
      : {}),
  };
  return {
    type: media.type, label: media.label, title: media.title, author: media.author, durationSeconds: media.durationSeconds,
    videoId: media.videoId, url: media.url, isPhotoGallery: media.isPhotoGallery,
    domain: media.domain, contentStatus: media.contentStatus,
    ...(omitContent ? {} : {
      imageMd5: media.imageMd5,
      ...(media.animatedHint ? { animatedHint: true } : {}),
      resources: media.resources?.map(resource => ({ resourceRef: resource.resourceRef, label: resource.label })),
    }),
  };
}

function messageValue(message, options) {
  const value = [message.sender || message.direction, message.kind || 'text', message.text || '', mediaValue(message.media, options)];
  if (message.reference) value.push({ reference: { text: message.reference.text, scope: message.reference.scope } });
  return value;
}

// 展示时间和 DOM 选择器会变化；核对真正的消息内容及媒体资源。
export function messageFingerprint(message) {
  return hash(messageValue(message));
}

// 普通图片/表情还没拿到稳定字节（没有 imageMd5，也没有资源引用）时，内容字段不参与“是否被改动”的比对。
export function mediaContentPending(media) {
  if (!media || media.type === 'shared-work') return false;
  const hasDigest = typeof media.imageMd5 === 'string' && media.imageMd5.length > 0;
  const hasResources = Array.isArray(media.resources) && media.resources.length > 0;
  return !hasDigest && !hasResources;
}

// 生成期间的同一条消息是否还是同一条：图片加载完成不算改动；两侧都就绪后内容不同才算改动。
export function messageContentEqual(a, b) {
  if (messageFingerprint(a) === messageFingerprint(b)) return true;
  const before = a?.media, after = b?.media;
  if (!before || !after || before.type !== after.type || before.type === 'shared-work') return false;
  if (!mediaContentPending(before) && !mediaContentPending(after)) return false;
  return hash(messageValue(a, { omitContent: true })) === hash(messageValue(b, { omitContent: true }));
}

export const messageContent = messages => messages.map(message => ({ id: message.id, fingerprint: messageFingerprint(message) }));
