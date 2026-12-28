// Тексты моста людям — на языке панели; свои тексты моста — с пометкой «⚙️ Панель:».
import { readLanguage, translator } from "../console-core/i18n.mjs";
import { serviceText } from "../console-core/service-text.mjs";

// Сбой расшифровки — не сбой сообщения: агент получает причину и файл.
// Язык панели: голосовые расшифровываются на нём, служебные сообщения людям пишутся на нём.
export function voiceLanguage() {
  try { return readLanguage() ?? "ru"; } catch { return "ru"; }
}

export function tr(key, params) {
  return translator(voiceLanguage())(key, params);
}

// Свой текст моста человеку (ошибка, /status, заглушка хода) — с пометкой «⚙️ Панель:»
// (console-core/service-text.mjs): иначе его принимают за слова агента. Текст модели — без неё.
export function say(key, params) {
  return serviceText(tr(key, params), tr);
}
