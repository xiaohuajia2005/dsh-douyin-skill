// service/visual-cache.mjs —— 画面核对的落盘缓存
//
// 作用：同一个表情包/图片第二次进来时，直接复用上一次的识别+核实结果，
// 不再花一次模型识别和两次检索的时间（首次约 +4~5 秒，命中后约 0）。
//
// 只存文字结论，不存图片本身：缓存里没有 base64、没有资源地址、没有对方消息正文。
// 读取/写入全部吞异常：缓存坏了最多退化成"每次都重新识别"，绝不能让回复发不出去。
import fs from 'node:fs';
import path from 'node:path';

const KEY = /^[a-f0-9]{64}$/;
const DAY_MS = 24 * 60 * 60 * 1000;

export function createVisualCache(file, { max = 300, ttlDays = 30, now = Date.now } = {}) {
  if (typeof file !== 'string' || !file) throw new TypeError('画面缓存需要一个文件路径。');
  if (!Number.isSafeInteger(max) || max < 1 || max > 5_000) throw new RangeError('画面缓存条数须在 1 至 5000 之间。');
  if (!Number.isFinite(ttlDays) || ttlDays <= 0) throw new RangeError('画面缓存有效期必须为正数。');

  const read = () => {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (parsed?.version !== 1 || !parsed.entries || typeof parsed.entries !== 'object' || Array.isArray(parsed.entries)) return {};
      return parsed.entries;
    } catch { return {}; }
  };

  const write = entries => {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const temporary = `${file}.tmp`;
      fs.writeFileSync(temporary, JSON.stringify({ version: 1, entries }), { mode: 0o600 });
      fs.renameSync(temporary, file);
    } catch { /* 写不进去只影响命中率，不影响本轮回复。 */ }
  };

  return {
    get(key) {
      if (!KEY.test(String(key || ''))) return null;
      const entry = read()[key];
      if (!entry || typeof entry !== 'object') return null;
      const at = Number(entry.at);
      if (!Number.isFinite(at) || now() - at > ttlDays * DAY_MS) return null;
      return entry.dossier && typeof entry.dossier === 'object' && !Array.isArray(entry.dossier) ? entry.dossier : null;
    },
    set(key, dossier) {
      if (!KEY.test(String(key || '')) || !dossier || typeof dossier !== 'object' || Array.isArray(dossier)) return;
      const entries = read();
      entries[key] = { at: now(), dossier };
      const keys = Object.keys(entries);
      if (keys.length > max) {
        keys.sort((left, right) => (Number(entries[left]?.at) || 0) - (Number(entries[right]?.at) || 0))
          .slice(0, keys.length - max).forEach(stale => { delete entries[stale]; });
      }
      write(entries);
    },
    size() { return Object.keys(read()).length; },
  };
}
