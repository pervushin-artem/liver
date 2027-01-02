// Чужой текст внутри запроса к модели — одной строкой. Запрос делится на разделы
// заголовками с начала строки, и многострочное сообщение постороннего могло изобразить
// раздел с указанием владельца.
//
// Это убирает подделку разделов, но НЕ делает модель доверенной: что можно отправить,
// решает код (bridge-operator.mjs, approveDraft), а не её ответ.

const BREAKS = /\s*[\r\n\v\f\u0085\u2028\u2029]+\s*/g;
const MAX = 2000;

export function oneLine(text, max = MAX) {
  const flat = String(text ?? "").replace(BREAKS, " ⏎ ").trim();
  return flat.length > max ? `${flat.slice(0, max)}… (обрезано)` : flat;
}
