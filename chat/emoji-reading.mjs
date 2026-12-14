// 2026-12-14：表情包要读出"它在对话里干什么"，不能只给视觉描述。
//
// 病根：以前表情包走的是画面识别链路，交给回复模型的只有"图里有什么"。
// 谢太傅那轮最典型——对方发一个火苗，识别遍把它认成「火焰图标」，联网也"验"到了
// （搜这个词当然有结果），于是回复「这小火苗怪可爱的，烤鱼还是煮鱼呀」，
// 对方回「？」「啥？」。那个火苗是抖音的续火花互动，根本没有内容可聊。
//
// 皖江哈士奇那轮相反：对方说着「还在数据准备阶段」，配一个困猫，
// 作用是对"没睡/熬夜"的自嘲或嘴硬，回复却去点评「这猫眼睛都快睁不开了」，
// 把情绪线换成了看图说话。
//
// 所以这里不产出 caption，只产出三样东西：这一轮它在干什么（role）、
// 为什么这么判（intent）、接话该往哪儿落（carry）。视觉细节不进这里。

// 平台互动类图标。抖音的"火花"是连续聊天天数，点一下只是续上，不是一句话。
const PLATFORM_LABEL = /(?:火花|续火|火苗|火焰|打卡|连续聊|天数)/u;
// 文字已经说了困/累/熬夜，表情多半是在放大这个状态（自嘲、嘴硬），不是要你看图。
const TIRED_TEXT = /(?:困|累|熬夜|没睡|失眠|通宵|撑不住|睁不开|犯困|打盹|起不来|早起)/u;
const GREET_TEXT = /^(?:你好|您好|嗨|hi|hello|在吗|早|早上好|中午好|下午好|晚上好|晚安|哈喽)/iu;

const textOf = (messages = []) => (Array.isArray(messages) ? messages : [])
  .filter(message => message?.sender === 'incoming' && typeof message.text === 'string')
  .slice(-4)
  .map(message => message.text.trim())
  .filter(Boolean)
  .join(' ')
  .slice(0, 500);

// 上一句自己说的话也是语境：「别熬夜了」之后来一个困猫，是在回应这句关心。
const lastOutgoingText = (messages = []) => {
  const list = Array.isArray(messages) ? messages : [];
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const item = list[index];
    if (item?.sender === 'outgoing' && typeof item.text === 'string' && item.text.trim()) return item.text.trim();
  }
  return '';
};

// 所有角色共用的接话口径：跟人不跟图。
export const EMOJI_CARRY = '先接对方这句话的态度，维持上一轮的话题或情绪线；图的细节最多顺带一句，'
  + '不描述它的样子（颜色、动作、眼睛、表情），不能反客为主另起话题。';

const READING = {
  spark: {
    intent: '这是平台的互动图标（续火花、打卡这一类），作用是把连续聊天天数续上，不是一句有内容的话。',
  },
  contrast: {
    intent: '这轮的话或紧接的上一句在说困、累、熬夜；表情是在放大那个状态，作用多半是自嘲或嘴硬的反差，不是让你点评这个表情。',
  },
  greet: {
    intent: '配在招呼边上的表情，作用是递个情绪，不是要你聊它。',
  },
  reaction: {
    intent: '对方只递了一个情绪，没有带新话题；如果这是续火花这类平台图标，那只是互动，不是内容。',
    lateNight: '只递了一个表情，没有新话题；这个点了，多半是随手递个情绪（累、困、懒得打字），主线还是上一句在说的事。',
  },
  accompany: {
    intent: '给这句话补语气，作用在情绪上，不是另起一个话题。',
  },
};

// 深夜（22 点到次日 6 点）只发一个表情，多半是"累但懒得说"，不是想聊这张图。
const isLateNight = now => {
  const hour = new Date(now).getHours();
  return Number.isFinite(hour) && (hour >= 22 || hour < 6);
};

// 返回 { role, intent, carry }。role 只用于内部判断与测试，intent/carry 才是给模型看的。
export function readEmoji({ observation, messages = [], now = Date.now() } = {}) {
  const label = typeof observation?.media?.label === 'string' ? observation.media.label.slice(0, 120) : '';
  const text = textOf(messages);
  const context = (text + ' ' + lastOutgoingText(messages)).trim();
  const role = !text
    ? (PLATFORM_LABEL.test(label) ? 'spark' : 'reaction')
    : (TIRED_TEXT.test(context) ? 'contrast'
      : (PLATFORM_LABEL.test(label) ? 'spark'
        : (GREET_TEXT.test(context) ? 'greet' : 'accompany')));
  const intent = role === 'reaction' && !text && isLateNight(now) ? READING.reaction.lateNight : READING[role].intent;
  return { role, intent, carry: EMOJI_CARRY };
}
