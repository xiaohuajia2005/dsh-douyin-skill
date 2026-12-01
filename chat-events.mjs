// 2026-12-01：私信事件补记发送方与媒体类型。
// `message.received` 原来只有 { id, text }，事后要判断「那张卡片是谁发的、是视频还是表情」，
// 只能回翻 chat-watermarks.json 里的 context——事件流水本身缺这两个字段等于白记。
// 12-01 排查「它说自己只看到封面」时就是这么绕了一圈才定位到 outgoing 分享卡片。
const MEDIA_FIELDS = [['videoId', 80], ['title', 120], ['author', 80], ['label', 60]];

const clean = (value, limit) => [...String(value).replace(/[\u0000-\u001f\u007f]/gu, ' ')].slice(0, limit).join('');

// 只记媒体类型与可核对的标识，不把整个 media 对象写进流水（帧、链接等体积大且会变）。
export function receivedEventSummary(item) {
  const source = item && typeof item === 'object' ? item : {};
  const row = {
    id: typeof source.id === 'string' ? source.id : String(source.id ?? ''),
    sender: typeof source.sender === 'string' ? source.sender : null,
    text: typeof source.text === 'string' ? source.text : '',
  };
  const media = source.media && typeof source.media === 'object' && typeof source.media.type === 'string' ? source.media : null;
  if (!media) { row.media = null; return row; }
  const summary = { type: clean(media.type, 32) };
  for (const [key, limit] of MEDIA_FIELDS) {
    const value = media[key];
    if (typeof value !== 'string' || !value.trim()) continue;
    summary[key] = clean(value.trim(), limit);
  }
  row.media = summary;
  return row;
}
