// Общая основа команд владельца в меню бота (/restart, /model, /effort, /liver; docs/ЧАТЫ.md, «Команды
// владельца в Telegram»): кто может, разбор команды и нажатия, одноразовые кнопки со сроком.
// Сами команды — console-core/telegram-restart.mjs, telegram-agent-setting.mjs и telegram-liver.mjs,
// их перечень и разбор входящего — console-core/telegram-commands.mjs.
//
// Кто может: только владелец (commandOwnerOf: id из 2FA, без неё — единственный человек списка
// доступа, как у копий писем агентов) и только в своей личке с ботом. Кнопка принимается только
// от владельца, в его личке, на том самом сообщении, с одноразовым ключом и пока не вышел срок.
//
// Запрос с кнопками лежит файлом в каталоге состояния бота (panel-<команда>.json): переживает
// перезапуск процесса, который спрашивал. Забирается переименованием (take) — из двух процессов
// (уходящего и нового) запрос получает ровно один.
import { randomBytes } from "node:crypto";
import { linkSync, renameSync, rmSync } from "node:fs";

import { parseAgentKey } from "./agent-status.mjs";
import { ENGINES } from "./engines.mjs";
import { readJsonOptional, readJsonState, writeFileAtomic } from "./fsutil.mjs";
import { isEnrolled, readTotpConfig } from "./guard.mjs";
import { FALLBACK, readLanguage, translator } from "./i18n.mjs";
import { ownerChatOf } from "./owner-chat.mjs";
import { sameSecret } from "./signature.mjs";

/** Сколько действуют кнопки. */
export const CONFIRM_MS = 2 * 60_000;
/** Запрос /liver и просьбы агента о панели (liver-ask.mjs) в каталоге состояния бота: открыт один на двоих. */
export const LIVER_FILE = "panel-liver.json";
/** Отказ в одной группе — не чаще раза в этот срок: участники не засыплют чат ответами бота. */
export const GROUP_REFUSAL_MS = 10 * 60_000;
/** Кнопка: lvr-<команда>:<выбор>:<ключ запроса>; callback_data Telegram — до 64 байт. */
export const CALLBACK_PREFIX = "lvr-";
const CALLBACK_RE = /^lvr-([a-z]{1,16}):([a-z0-9]{1,8}):([A-Za-z0-9_-]{16})$/;
const COMMAND_RE = /^\/([a-z]{1,32})(?:@([A-Za-z0-9_]{1,64}))?(?:\s|$)/;
const ID_RE = /^\d{1,20}$/;

/** Тексты на языке панели: от лаунчера (AGENT_CONSOLE_LANG, у плагина), иначе из настроек. */
export function commandTranslator(env = process.env) {
  return translator(String(env.AGENT_CONSOLE_LANG ?? "").trim() || readLanguage(env) || FALLBACK);
}

/** Ключ агента для команды супервизору («движок:id»); не агент реестра — "" (команд нет). */
export function commandTargetOf({ engine, id } = {}) {
  const parsed = parseAgentKey(`${String(engine ?? "").trim()}:${String(id ?? "").trim()}`);
  return parsed && ENGINES.includes(parsed.kind) ? `${parsed.kind}:${parsed.name}` : "";
}

/** Владелец агента: id из 2FA; без 2FA — единственный человек списка доступа (ownerChatOf). */
export function commandOwnerOf(agent, env = process.env) {
  try {
    const owner = isEnrolled(env) ? String(readTotpConfig(env)?.ownerUserId ?? "") : ownerChatOf(agent, env);
    return ID_RE.test(owner) ? owner : "";
  } catch { return ""; } // реестр или 2FA не читаются — владельца не знаем, команд нет
}

/**
 * Имя команды из списка names, если сообщение — она: текст (не подпись к файлу) с командой в
 * начале, как её помечает Telegram (bot_command с нуля). botUsername — имя этого бота: команда с
 * чужим именем — не наша; null — имя уже сверил тот, кто зовёт (grammy в плагине). Иначе "".
 */
export function commandNameOf(message, names, botUsername = null) {
  const m = COMMAND_RE.exec(typeof message?.text === "string" ? message.text : "");
  const first = message?.entities?.[0];
  if (!m || first?.type !== "bot_command" || first.offset !== 0 || !names.includes(m[1])) return "";
  if (!m[2] || botUsername === null) return m[1];
  return Boolean(botUsername) && m[2].toLowerCase() === String(botUsername).toLowerCase() ? m[1] : "";
}

/**
 * Что делать с командой: ask — исполнять; group — отказ в группе; not-owner — отказ человеку;
 * drop — тишина (known: чат открыт этому боту — личка из списка доступа или группа из списка;
 * посторонним бот не отвечает ничем, как на любое их сообщение).
 */
export function commandVerdict({ chatType, chatId, senderId, ownerId, known = false }) {
  const owner = ID_RE.test(String(ownerId ?? "")) ? String(ownerId) : "";
  if (owner && chatType === "private" && String(senderId) === owner && String(chatId) === owner) return "ask";
  if (!known) return "drop";
  return chatType === "private" ? "not-owner" : "group";
}

/** Нажатие кнопки команды: { name, choice, token } или null. */
export function parseCallback(data) {
  const m = CALLBACK_RE.exec(String(data ?? ""));
  return m ? { name: m[1], choice: m[2], token: m[3] } : null;
}

/** Данные кнопки; выбор — короткое слово или номер варианта. */
export const callbackData = (name, choice, token) => `${CALLBACK_PREFIX}${name}:${choice}:${token}`;
export const newToken = () => randomBytes(12).toString("base64url");

const validRecord = (v) => v !== null && typeof v === "object" && typeof v.token === "string" && ID_RE.test(String(v.chatId)) && Number.isSafeInteger(v.messageId);

/**
 * Запрос одной команды с кнопками — файлом file. onExpire(record) — показать, что срок кнопок
 * вышел (запрос уже забран). Таймер срока — один на запрос: у команды один открытый запрос.
 * readTaken — чтение забранного файла (тесты подменяют его, чтобы записать запрос посреди take).
 */
export function createButtonStore({ file, log, now, onExpire, readTaken = readJsonOptional }) {
  let timer = null;
  const quiet = (what) => (error) => log(`${what}: ${error?.message ?? error}`);

  function read() {
    try { return readJsonState(file, { valid: validRecord, onCorrupt: ({ aside }) => log(`запрос испорчен, отложен в ${aside}`) }); }
    catch (error) { quiet("запрос не читается")(error); return null; }
  }
  // Забрать запрос себе: из двух процессов (уходящего и нового) переименование удаётся одному.
  function take(token) {
    const taken = `${file}.${process.pid}-${randomBytes(4).toString("hex")}.taken`;
    try { renameSync(file, taken); } catch (error) {
      if (error?.code !== "ENOENT") quiet("запрос не забран")(error);
      return null;
    }
    try {
      const record = readTaken(taken);
      if (validRecord(record) && sameSecret(record.token, token)) return record;
      // Успел смениться — чужой запрос на место, но только если места никто не занял: более
      // новый запрос (записан после переименования) не затирается. Жёсткая ссылка появляется
      // целиком и не заменяет существующий файл, в отличие от переименования.
      try { linkSync(taken, file); } catch (error) {
        if (error?.code !== "EEXIST") quiet("чужой запрос не возвращён")(error);
      }
      return null;
    } catch (error) { quiet("запрос не прочитан")(error); return null; }
    finally { rmSync(taken, { force: true }); }
  }
  const write = (record) => writeFileAtomic(file, JSON.stringify(record));

  function arm(record) {
    clearTimeout(timer);
    timer = setTimeout(() => { void expire(record.token).catch(quiet("срок кнопок")); }, Math.max(0, record.expiresAt - now()) + 50);
    timer.unref?.();
  }
  async function expire(token) {
    const current = read();
    if (!current || !sameSecret(current.token, token) || current.state !== "asked") return;
    if (now() < current.expiresAt) { arm(current); return; }
    const record = take(token);
    if (record) await onExpire(record);
  }
  /** Новый процесс: открытые кнопки прежнего — дождаться их срока или закрыть уже истёкшие. */
  async function resumeAsked(record = read()) {
    if (record?.state !== "asked") return false;
    if (now() < record.expiresAt) arm(record);
    else await expire(record.token);
    return true;
  }

  /** Свой файл команды рядом с запросом. */
  const fileNear = (suffix) => file.replace(/\.json$/, `-${suffix}.json`);

  return { read, take, write, arm, expire, resumeAsked, fileNear, disarm: () => clearTimeout(timer) };
}
