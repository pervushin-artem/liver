// Общий помощник правок server.ts Telegram-плагина Claude: замена по якорям, каждый ровно один
// (корень правок — console-core/plugin-reply-patch.mjs;
// карта модулей — docs/ЧАТЫ.md, «Код правки плагина»).

/** Конец строки файла: плагин бывает и с CRLF. */
export const eolOf = (source) => (source.includes("\r\n") ? "\r\n" : "\n");

/** Правки [было, стало] по порядку, каждый якорь — ровно один; иначе null. reverse — снять правки. */
export function applyEdits(source, edits, { reverse = false } = {}) {
  const eol = eolOf(source);
  let out = source;
  for (const pair of edits) {
    const [from, to] = (reverse ? [pair[1], pair[0]] : pair).map((s) => s.replaceAll("\n", eol));
    const at = out.indexOf(from);
    if (at < 0 || out.indexOf(from, at + 1) >= 0) return null;
    out = out.slice(0, at) + to + out.slice(at + from.length);
  }
  return out;
}

/**
 * Итог вставки {text, state}: все правки легли — новый текст и done (patched — первая установка,
 * updated или upgraded — обновление прежней версии), иначе исходный текст и no-anchor: частичная
 * правка сломала бы плагин.
 */
export function editResult(source, edits, done = "patched") {
  const text = applyEdits(source, edits);
  return text === null ? { text: source, state: "no-anchor" } : { text, state: done };
}
