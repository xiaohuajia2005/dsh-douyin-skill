// agent/visual-dossier.mjs —— 「看图 → 认名 → 核实」的纯函数层
//
// 2026-11-29：私信回复原先只靠模型自觉：提示词要求它认不出专名就先喊 [[DY_SEARCH]]，
// 实测它会把《崩坏：星穹铁道》的昔涟说成《原神》八重神子，还用过「图片内容 识别」
// 这种等于没查的查询词。于是把这一步从"模型自觉"改成"代码保证"：
//   识别遍（窄提示词，只出 JSON） → 候选名逐个检索 → 只有检索结果里真出现这个名字才算 verified
// 本文件只做判定与裁剪，不碰网络、不碰模型、不碰文件，方便离线全量测试。
//
// 边界：see/text/candidates 全部有长度上限；候选名里出现换行、[[ ]] 标记一律丢弃，
// 避免模型用识别结果反过来构造内部指令。
import { createHash } from 'node:crypto';

export const VISUAL_LIMITS = Object.freeze({
  maxFrames: 4,          // 识别遍最多送 4 帧（一条消息一帧，GIF 例外）
  maxCandidates: 3,      // 识别器最多给 3 个候选
  maxQueries: 2,         // 每轮最多查 2 个候选，控住延迟与额度
  seeChars: 160,
  textChars: 200,
  nameChars: 40,
  workChars: 40,
  queryChars: 80,
  identifyTokens: 320,
  identifyMs: 30_000,    // 识别遍超时：超时就当没认出来，不阻断回复；视觉模型 + 多帧图片 9 秒不够
  searchMs: 30_000,      // 单个候选的检索超时：modsearch 的 keyless 引擎实测 8-15s，7s 会在返回前 abort 成 found:0
});

const clean = value => String(value ?? '').replace(/[\u0000-\u001f\u007f]/gu, ' ').replace(/\s+/gu, ' ').trim();

const bound = (value, maximum) => [...clean(value)].slice(0, maximum).join('').trim();

// 候选名必须是"一个能说出口的专名"：不能带换行、不能带内部标记、不能是整句话。
function usableName(value) {
  const name = bound(value, VISUAL_LIMITS.nameChars);
  if (!name) return '';
  if (name.includes('[[') || name.includes(']]')) return '';
  if (/^(?:未知|不确定|看不出来|无法识别|不知道)$/u.test(name)) return '';
  return name;
}

// 剥掉代码块围栏与前后废话，只留第一个完整 JSON 对象。
function extractJson(text) {
  if (typeof text !== 'string') return null;
  const body = text.replace(/^\s*```(?:json)?\s*/i, '').replace(/\s*```\s*$/i, '').trim();
  const start = body.indexOf('{'), end = body.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try { return JSON.parse(body.slice(start, end + 1)); } catch { return null; }
}

// 识别遍的输出解析。宁可返回 null（当作没认出来），也不要放半截脏数据进提示词。
export function parseIdentifyOutput(text) {
  const parsed = extractJson(text);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const see = bound(parsed.see, VISUAL_LIMITS.seeChars);
  const visibleText = bound(parsed.text, VISUAL_LIMITS.textChars);
  const raw = Array.isArray(parsed.candidates) ? parsed.candidates : [];
  const candidates = [], seen = new Set();
  for (const item of raw) {
    if (candidates.length >= VISUAL_LIMITS.maxCandidates) break;
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const name = usableName(item.name);
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const confidence = typeof item.confidence === 'number' && Number.isFinite(item.confidence)
      ? Math.min(1, Math.max(0, item.confidence)) : 0.5;
    const evidence = bound(item.evidence, 120);
    candidates.push({ name, work: bound(item.work, VISUAL_LIMITS.workChars), confidence, ...(evidence ? { evidence } : {}) });
  }
  candidates.sort((left, right) => right.confidence - left.confidence);
  if (!see && !visibleText && !candidates.length) return null;
  return { see, text: visibleText, candidates };
}

// 缓存键只看第一帧的字节：同一个表情包/图片第二次进来直接命中，不再识别也不再检索。
export function visualFrameKey(frames) {
  const list = Array.isArray(frames) ? frames : [];
  const frame = list.find(item => item && typeof item.data === 'string' && item.data);
  if (!frame) return '';
  return createHash('sha256').update(String(frame.mimeType || '')).update('\0').update(frame.data).digest('hex');
}

// 只查最靠前的候选；带上作品名能明显提高检索命中率（「昔涟 崩坏：星穹铁道」）。
export function pickCandidateQueries(dossier, max = VISUAL_LIMITS.maxQueries) {
  const candidates = Array.isArray(dossier?.candidates) ? dossier.candidates : [];
  const queries = [], seen = new Set();
  for (const candidate of candidates) {
    if (queries.length >= max) break;
    const name = usableName(candidate?.name);
    if (!name) continue;
    // 2026-12-03：把握不足的候选不查——查到名字不等于画面就是它，宁可不报也不误报。
    const confidence = typeof candidate?.confidence === 'number' && Number.isFinite(candidate.confidence) ? candidate.confidence : 0.5;
    if (confidence < 0.5) continue;
    const work = bound(candidate?.work, VISUAL_LIMITS.workChars);
    const query = bound(work ? `${name} ${work}` : name, VISUAL_LIMITS.queryChars);
    if (!query || seen.has(query)) continue;
    seen.add(query);
    queries.push(query);
  }
  return queries;
}

// 核实：检索结果（标题或摘录）里必须逐字出现候选名，才算 verified。
// 搜索引擎对生造词也会硬凑结果，所以"查到了东西"不等于"查到了它"。
export function verifyCandidates(dossier, hits) {
  const candidates = Array.isArray(dossier?.candidates) ? dossier.candidates : [];
  const list = Array.isArray(hits) ? hits : [];
  const verified = [], unverified = [];
  for (const candidate of candidates) {
    const name = usableName(candidate?.name);
    if (!name) continue;
    const hit = list.find(entry => typeof entry?.query === 'string' && entry.query.includes(name));
    const items = Array.isArray(hit?.result?.items) ? hit.result.items : [];
    const needle = name.toLowerCase();
    const matches = items.filter(item => `${item?.title || ''} ${item?.snippet || ''}`.toLowerCase().includes(needle));
    if (matches.length) verified.push({ name, work: bound(candidate?.work, VISUAL_LIMITS.workChars), sources: matches.length });
    else unverified.push(name);
  }
  return { verified, unverified };
}

// 交给回复模型的payload：只留能核对的部分，不复述检索原文，也不带来源链接。
export function buildVisualDossier(dossier, verification) {
  return {
    see: bound(dossier?.see, VISUAL_LIMITS.seeChars),
    text: bound(dossier?.text, VISUAL_LIMITS.textChars),
    verified: (Array.isArray(verification?.verified) ? verification.verified : []).slice(0, VISUAL_LIMITS.maxCandidates)
      .map(item => ({ name: bound(item.name, VISUAL_LIMITS.nameChars), ...(item.work ? { work: bound(item.work, VISUAL_LIMITS.workChars) } : {}), sources: Number.isSafeInteger(item.sources) ? item.sources : 0 })),
    unverified: (Array.isArray(verification?.unverified) ? verification.unverified : []).slice(0, VISUAL_LIMITS.maxCandidates)
      .map(item => bound(item, VISUAL_LIMITS.nameChars)).filter(Boolean),
  };
}
