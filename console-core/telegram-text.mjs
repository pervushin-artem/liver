// Деление и обрезка исходящего текста Telegram — одно правило у всех отправителей: роутер
// чатов, мост Codex, секретарь, копия письма агента, вопрос о разрешении. Плагин Telegram
// Claude получает этот файл целиком вставкой (console-core/plugin-reply-patch.mjs, вставки
// «text split» и permission), поэтому модуль самодостаточен: без импортов и внешних имён.
//
// Пределы Bot API: текст сообщения — 1–4096 знаков, подпись к файлу — 0–1024, оба — после
// разбора разметки. Смещения сущностей Telegram считает в единицах UTF-16. Здесь длина — длина
// строки JS (тоже единицы UTF-16) и до разбора разметки: кодовых точек не больше, чем единиц
// UTF-16, а экранирование MarkdownV2 только добавляет знаки. Часть в пределе поэтому не длиннее
// предела Telegram при любом его способе счёта.
//
// Где режется:
// - никогда внутри графемы (Intl.Segmenter): эмодзи, флаг, семья через ZWJ, буква с
//   диакритикой остаются целыми. Графема длиннее предела режется между кодовыми точками; пару
//   суррогатов не делит ничто (при пределе 1 часть с такой парой — в 2 единицы);
// - режим "newline" — по абзацу, потом по строке во второй половине куска, потом по пробелу
//   (как chunk() Telegram-плагина), "length" — по пределу; переводы строк в начале следующей
//   части отбрасываются, как у плагина;
// - markdownV2: разрез не отделяет «\» от экранируемого знака. Сущность (жирный, код),
//   разрезанная пополам, не чинится: такую часть Telegram отклоняет, и отправитель поступает
//   как с любой ошибкой разметки.

export const TELEGRAM_TEXT_LIMIT = 4096;
export const TELEGRAM_CAPTION_LIMIT = 1024;

const graphemes = typeof Intl === "object" && typeof Intl.Segmenter === "function"
  ? new Intl.Segmenter("en", { granularity: "grapheme" }) : null;
const isHighSurrogate = (code) => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code) => code >= 0xdc00 && code <= 0xdfff;

/** Граница кодовой точки не дальше at: пара суррогатов не делится. */
function codePointFloor(text, at) {
  return at > 0 && at < text.length && isLowSurrogate(text.charCodeAt(at)) && isHighSurrogate(text.charCodeAt(at - 1)) ? at - 1 : at;
}

/**
 * Граница графемы не дальше at; 0 — первая графема длиннее at. Граница перед знаком зависит
 * только от текста до него и от него самого (правила UAX #29 смотрят влево), поэтому
 * размечается начало текста до знака в at включительно, а не весь текст: цена — O(at).
 */
function graphemeFloor(text, at) {
  if (at >= text.length) return text.length;
  if (at <= 0) return 0;
  if (!graphemes) return codePointFloor(text, at);
  // Не containing(at): в Bun (плагин) он у начала пары суррогатов отдаёт предыдущую графему.
  let floor = 0;
  for (const { index } of graphemes.segment(text.slice(0, at + 2))) {
    if (index > at) break;
    floor = index;
  }
  return floor;
}

/** Перед cut — нечётное число «\»: разрез отделил бы экранирование MarkdownV2 от знака. */
function splitsEscape(text, cut) {
  let n = 0;
  while (cut - n > 0 && text.charCodeAt(cut - n - 1) === 92) n++;
  return n % 2 === 1;
}

/** Где резать не дальше at: граница графемы, иначе кодовой точки; всегда больше 0. */
function cutAt(text, at, markdownV2) {
  let cut = graphemeFloor(text, at);
  if (markdownV2) while (cut > 0 && splitsEscape(text, cut)) cut = graphemeFloor(text, cut - 1);
  if (cut > 0) return cut;
  cut = codePointFloor(text, at);
  if (cut > 0) return cut;
  return isHighSurrogate(text.charCodeAt(0)) && isLowSurrogate(text.charCodeAt(1)) ? 2 : 1;
}

/**
 * Части не длиннее limit единиц UTF-16. mode — "newline" или "length"; markdownV2 — текст с
 * разметкой MarkdownV2 (экранирование не разрывается). limit — из access.json владельца
 * (textChunkLimit): дробный округляется вниз, меньше 1 — 1, не число — предел Telegram.
 */
export function chunkText(text, rawLimit, mode, { markdownV2 = false } = {}) {
  const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.floor(rawLimit)) : TELEGRAM_TEXT_LIMIT;
  const whole = String(text);
  if (whole.length <= limit) return [whole];
  const out = [];
  let rest = whole;
  while (rest.length > limit) {
    let cut = limit;
    if (mode === "newline") {
      const para = rest.lastIndexOf("\n\n", limit);
      const line = rest.lastIndexOf("\n", limit);
      const space = rest.lastIndexOf(" ", limit);
      cut = para > limit / 2 ? para : line > limit / 2 ? line : space > 0 ? space : limit;
    }
    cut = cutAt(rest, cut, markdownV2);
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n+/, "");
  }
  if (rest) out.push(rest);
  return out;
}

/** Текст не длиннее max единиц UTF-16: лишнее отрезается по границе графемы, в конце — tail. */
export function clipText(text, max, tail = "…") {
  const s = String(text ?? "");
  if (s.length <= max) return s;
  const room = max - tail.length;
  if (room <= 0) return "";
  return s.slice(0, graphemeFloor(s, room) || codePointFloor(s, room)) + tail;
}
