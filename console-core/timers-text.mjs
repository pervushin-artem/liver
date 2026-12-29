// Тексты итогов таймеров (locales/*/core-timers.json): итог хранит detail по-русски и рядом
// ключ для перевода; веб-панель показывает его на своём языке. Часть таймеров панели
// (console-core/timers.mjs — корень, docs/ТАЙМЕРЫ.md).

import { translator } from "./i18n.mjs";

// --- тексты (locales/*/core-timers.json) ----------------------------------------
//
// Итог срабатывания (lastResult, строка истории) хранит detail по-русски — его читают
// консоль, timers-cli и тесты — и рядом detailKey/detailParams, чтобы веб-панель
// показала его на своём языке (resultText). Параметр может сам быть фразой
// { key, params }: так «не доставлено за 30 мин: <причина>» переводится целиком.

let ruTranslator = null;
export function ru() { return (ruTranslator ??= translator("ru")); }

function render(key, params, t) {
  const filled = {};
  for (const [name, value] of Object.entries(params ?? {})) {
    filled[name] = value && typeof value === "object" && typeof value.key === "string" ? render(value.key, value.params, t) : value;
  }
  return t(key, filled);
}

/** Поля итога: detail по-русски плюс ключ для перевода. */
export function detailOf(key, params = {}) {
  return { detail: render(key, params, ru()), detailKey: key, detailParams: params };
}

/** Текст ошибки как параметр фразы: у TextError — сама фраза, у прочих — как есть. */
export function errorPhrase(error) {
  return error?.key ? { key: error.key, params: error.params } : String(error?.message ?? error ?? "");
}

/** Пояснение итога (lastResult, строки истории) на языке t; старые записи без ключа — как есть. */
export function resultText(result, t = ru()) {
  if (!result) return "";
  if (result.detailKey && (t.has?.(result.detailKey) ?? true)) return render(result.detailKey, result.detailParams, t);
  return String(result.detail ?? "");
}

/** Итог с detail на языке t (для ответов веб-панели). */
export function localizeResult(result, t = ru()) {
  return result ? { ...result, detail: resultText(result, t) } : result;
}
