// Идентификаторы агентов и проектов.
//
// id агента — это ещё и имя каталога состояния и часть командной строки, по
// которой панель узнаёт живую сессию. Поэтому только строчная латиница, цифры и
// дефис: ни пробелов, ни кириллицы (кириллица в путях ломает git worktree и
// cmd.exe), ни точек (`..` вывел бы каталог состояния за пределы channels).

import { TextError, translator } from "./i18n.mjs";

const ID_RE =/^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const ID_MAX_LENGTH = 64;
// Имена устройств Windows. Каталог channels\con Node создаёт, а PowerShell 5.1
// его не видит (Test-Path → False): лаунчер такого агента не поднялся бы.
const RESERVED_RE = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/;

/** Ошибка id ключом словаря — { key, params } — или null, если id годен. */
export function idIssue(value) {
  const id = String(value ?? "");
  if (!id) return { key: "registry.id.empty", params: {} };
  if (id.length > ID_MAX_LENGTH) return { key: "registry.id.too_long", params: { max: ID_MAX_LENGTH } };
  if (!ID_RE.test(id)) return { key: "registry.id.charset", params: {} };
  if (RESERVED_RE.test(id)) return { key: "registry.id.reserved", params: { id } };
  return null;
}

/** Возвращает текст ошибки на языке t (по умолчанию по-русски) или пустую строку. */
export function idProblem(value, t = translator("ru")) {
  const issue = idIssue(value);
  return issue ? t(issue.key, issue.params) : "";
}

/** Негодный id — исключение TextError (веб-панель покажет его на своём языке). */
export function checkId(value) {
  const issue = idIssue(value);
  if (issue) throw new TextError(issue.key, issue.params);
}

export function isValidId(value) {
  return idIssue(value) === null;
}

/** Telegram user id — положительное целое; храним строкой, как плагин. */
export function normalizeUserId(value) {
  const text = String(value ?? "").trim();
  if (!/^\d{1,20}$/.test(text)) throw new TextError("registry.id.bad_user", { value: text });
  return text;
}

/** chat id группы — отрицательное целое (у супергрупп начинается с -100). */
export function normalizeGroupId(value) {
  const text = String(value ?? "").trim();
  if (!/^-\d{1,20}$/.test(text)) throw new TextError("registry.id.bad_group", { value: text });
  return text;
}

// Транслитерация для id из названия: человек пишет «Дом» или «Помощник по почте»,
// а id получается сам — dom, pomoshchnik-po-pochte. Придумывать id новичку не нужно.
const TRANSLIT = {
  а: "a", б: "b", в: "v", г: "g", д: "d", е: "e", ё: "e", ж: "zh", з: "z", и: "i", й: "y", к: "k", л: "l", м: "m",
  н: "n", о: "o", п: "p", р: "r", с: "s", т: "t", у: "u", ф: "f", х: "kh", ц: "ts", ч: "ch", ш: "sh", щ: "shch",
  ъ: "", ы: "y", ь: "", э: "e", ю: "yu", я: "ya", і: "i", ї: "yi", є: "ye", ґ: "g",
};

/**
 * id из названия: латиница, цифры и дефис; занятые (taken) и имена устройств
 * Windows обходятся суффиксом -2, -3…; пустое название — fallback.
 */
export function idFromName(name, { taken = [], fallback = "item" } = {}) {
  const busy = new Set(taken);
  const latin = [...String(name ?? "").toLowerCase()].map((c) => TRANSLIT[c] ?? c).join("");
  let base = latin.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, ID_MAX_LENGTH - 4).replace(/-+$/, "");
  if (!base) base = fallback;
  if (RESERVED_RE.test(base)) base = `${base}-1`;
  let id = base;
  for (let n = 2; busy.has(id); n++) id = `${base}-${n}`;
  return id;
}
