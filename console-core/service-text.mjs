// Служебное сообщение панели в Telegram — с пометкой «⚙️ Панель:» (ключ panel.service_prefix).
//
// Мост Codex, плагин Telegram у Claude и роутер чатов пишут людям не только слова модели,
// но и свои: «Codex завершил задачу без текстового ответа», ошибки, /status, вопрос о
// разрешении. Без пометки владелец принимал их за ответ агента (26.12.2026). Пометку
// ставит отправитель в точке отправки, через эту функцию, а не каждая строка словаря:
// новый служебный текст не может её забыть. Текст модели и пересланное не помечаются.
// Письма агентов (📩/📤 «Сообщение от агента…», agent-mail-copy.mjs) помечены по-своему.

import { FALLBACK, availableLanguages, translator } from "./i18n.mjs";

export const SERVICE_PREFIX_KEY = "panel.service_prefix";

/** Пометки всех языков: текст, помеченный на любом из них, второй раз не помечается. */
let known = null;
function knownPrefixes() {
  if (!known) {
    known = availableLanguages().map(({ id }) => translator(id)(SERVICE_PREFIX_KEY)).filter((p) => p && p !== SERVICE_PREFIX_KEY);
  }
  return known;
}

/** Помечен ли текст как служебный панели (на любом языке). */
export function isServiceText(text) {
  const body = String(text ?? "").trimStart();
  return knownPrefixes().some((prefix) => body.startsWith(prefix));
}

/**
 * Текст с пометкой панели на языке t (переводчик i18n; нет — запасной язык). Пустой текст
 * остаётся пустым — отправитель по-прежнему его не шлёт; уже помеченный не помечается дважды.
 */
export function serviceText(text, t = translator(FALLBACK)) {
  const body = String(text ?? "");
  if (!body.trim() || isServiceText(body)) return body;
  let prefix = typeof t === "function" ? t(SERVICE_PREFIX_KEY) : "";
  if (!prefix || prefix === SERVICE_PREFIX_KEY) prefix = translator(FALLBACK)(SERVICE_PREFIX_KEY);
  return `${prefix} ${body}`;
}
