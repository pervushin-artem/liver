// Общий помощник правок server.ts Telegram-плагина Claude: замена по якорям, каждый ровно один
// (корень правок — console-core/plugin-reply-patch.mjs;
// карта модулей — docs/ЧАТЫ.md, «Код правки плагина»).

/** Каждая правка: якорь ровно один, иначе исходный текст и состояние no-anchor. */
export function applyEdits(source, edits, { reverse = false } = {}) {
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  let out = source;
  for (const pair of edits) {
    const [from, to] = (reverse ? [pair[1], pair[0]] : pair).map((s) => s.replaceAll("\n", eol));
    const at = out.indexOf(from);
    if (at < 0 || out.indexOf(from, at + 1) >= 0) return null;
    out = out.slice(0, at) + to + out.slice(at + from.length);
  }
  return out;
}
