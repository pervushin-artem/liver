// Токен бота в .env каталога состояния Claude-агента.
//
// Разбор у плагина простой: файл режется по "\n", строка сверяется с
// /^(\w+)=(.*)$/. Отсюда требования к записи:
// - без BOM — иначе первая строка не совпадёт с \w+ и токен не найдётся;
// - только LF — иначе \r попадёт в конец токена, и Telegram ответит 401.
//
// Значение токена отсюда НИКОГДА не возвращается и не попадает в текст ошибки:
// наружу уходит только «задан / не задан».

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { writeFileAtomic, stripBom } from "./fsutil.mjs";
import { TextError } from "./i18n.mjs";

const TOKEN_RE = /^\d{5,15}:[A-Za-z0-9_-]{30,}$/;
const KEY = "TELEGRAM_BOT_TOKEN";

export function envPath(stateDir) {
  return join(stateDir, ".env");
}

export function isPlausibleBotToken(token) {
  return TOKEN_RE.test(String(token ?? "").trim());
}

export function hasBotToken(stateDir) {
  const path = envPath(stateDir);
  if (!existsSync(path)) return false;
  return stripBom(readFileSync(path, "utf8"))
    .split(/\r?\n/)
    .some((line) => /^TELEGRAM_BOT_TOKEN=\S+/.test(line));
}

/** Токен бота или пустая строка. */
export function readBotToken(stateDir) {
  const path = envPath(stateDir);
  if (!existsSync(path)) return "";
  const line = stripBom(readFileSync(path, "utf8")).split(/\r?\n/).find((l) => l.startsWith(`${KEY}=`));
  return line ? line.slice(KEY.length + 1).trim() : "";
}

/** Записывает токен, сохраняя прочие строки файла. */
export function writeBotToken(stateDir, token) {
  const value = String(token ?? "").trim();
  if (!isPlausibleBotToken(value)) {
    throw new TextError("registry.token.bad_format");
  }
  const path = envPath(stateDir);
  const kept = existsSync(path)
    ? stripBom(readFileSync(path, "utf8")).split(/\r?\n/).filter((line) => line && !line.startsWith(`${KEY}=`))
    : [];
  writeFileAtomic(path, [`${KEY}=${value}`, ...kept].join("\n") + "\n");
  return { tokenSet: true };
}
