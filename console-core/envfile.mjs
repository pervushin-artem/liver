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

/**
 * Токен бота в тексте .env или пустая строка — одно правило на всех, кто его читает (панель Windows —
 * Get-ClaudeStateDirToken, panel/agent-token.ps1): имя с начала строки и «=» без пробелов, как у плагина.
 * «TELEGRAM_BOT_TOKEN = x» плагин не видит — и мы не видим. BOM и \r прощаем: роутеру они не мешают.
 */
export function botTokenIn(text) {
  for (const line of stripBom(text).split(/\r?\n/)) {
    const found = /^TELEGRAM_BOT_TOKEN=(\S+)/.exec(line);
    if (found) return found[1];
  }
  return "";
}

/** Токен бота из .env каталога агента или пустая строка. */
export function readBotToken(stateDir) {
  const path = envPath(stateDir);
  return existsSync(path) ? botTokenIn(readFileSync(path, "utf8")) : "";
}

export const hasBotToken = (stateDir) => Boolean(readBotToken(stateDir));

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
