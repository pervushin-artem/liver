// Кто, кроме владельца, писал агенту Claude в общем режиме — пометка, а не запрет
// (docs/ЧАТЫ.md, «Общий режим: таймеры и письма коллегам — с пометкой, кто был рядом»;
// docs/БЕЗОПАСНОСТЬ.md, «Таймеры»).
//
// В общем режиме лички и группы делят одну сессию. Участник группы может попросить агента
// завести таймер панели, своё расписание Claude Code или письмо коллеге, а срабатывает оно
// позже заданием «от владельца» — просьбу чужого человека отмыло бы расписание. Запрещать
// нельзя: модель видит сообщения не в тот миг, когда их получил плагин, и любой запрет «пока
// в разговоре чужое сообщение» отказывал бы и самому владельцу. Поэтому ничего не
// запрещается, а помечается:
// - плагин Telegram (вставка «foreign log» в console-core/plugin-reply-patch.mjs) после
//   проверки доступа дописывает сообщение не владельца в подписанный журнал
//   <каталог состояния агента>/foreign-log.json: чат, отправитель (имя очищено), время.
//   Последние KEEP_ENTRIES записей за KEEP_MS. Владелец — id из 2FA; без 2FA — тот, кто пишет
//   в личку (её плагин пускает только допущенных). Любая ошибка здесь — строка в журнал
//   плагина, сообщение доходит как всегда;
// - timers.mjs add/edit (агентом), письмо коллеге (send) и хук PreToolUse на CronCreate и
//   ScheduleWakeup смотрят, были ли такие сообщения за FOREIGN_WINDOW_MS до вызова, и
//   прикладывают происхождение `origin` — к таймеру, к письму, к копии расписания панели;
// - при срабатывании задание начинается строкой происхождения: модель знает, что просить
//   мог не владелец. Подпись журнала не сходится — «неизвестно», тоже с пометкой; файл не
//   прочитался (занят) — пометки нет.
//
// Журнала нет (агент поднят до этой версии, «сессия на чат», Codex) — пометок нет, всё как
// раньше. Каталог состояния закрыт файловым инструментам сессии; подпись — ключом агента из
// timers\keys\ (тоже в каталоге консоли). Это пометка для модели, а не граница: граница для
// групп — «сессия на чат» или отдельный агент.

import { createHmac, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { writeFileAtomic } from "./fsutil.mjs";
import { isEnrolled, readTotpConfig } from "./guard.mjs";
import { translator } from "./i18n.mjs";
import { agentKey, resolveAgent } from "./timers.mjs";

export const FOREIGN_LOG_FILE = "foreign-log.json";
/** Окно «рядом были не владельцы»: сообщения за столько до вызова. */
export const FOREIGN_WINDOW_MS = 30 * 60_000;
export const KEEP_ENTRIES = 50;
export const KEEP_MS = 24 * 60 * 60_000;
/** Сколько разных отправителей держит одна пометка. */
export const ORIGIN_MAX = 5;
const DOMAIN = "liver foreign-log v1";
const NAME_MAX = 40;

export const foreignLogFile = (stateDir) => join(stateDir, FOREIGN_LOG_FILE);

function sign(body, key) {
  return createHmac("sha256", Buffer.from(key, "hex")).update(`${DOMAIN}\n${JSON.stringify(body)}`).digest("hex");
}

const READ_TRIES = 3;
const READ_PAUSE_MS = 40;
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * { state: "ok", body } | { state: "missing" } | { state: "forged" } — подпись или разбор не
 * сходятся | { state: "unreadable" } — файл не прочитался (занят, нет прав) и после повторов.
 * Подделкой считается только неверное содержимое: занятый антивирусом файл — не она.
 */
export function readForeignLog(stateDir, key, { tries = READ_TRIES, read = readFileSync } = {}) {
  let text;
  for (let attempt = 1; ; attempt++) {
    try { text = read(foreignLogFile(stateDir), "utf8"); break; } catch (error) {
      if (error?.code === "ENOENT") return { state: "missing" };
      if (attempt >= tries) return { state: "unreadable" };
      pause(READ_PAUSE_MS);
    }
  }
  try {
    const { sig, ...body } = JSON.parse(text);
    const expected = Buffer.from(sign(body, key), "hex");
    const given = Buffer.from(String(sig ?? ""), "hex");
    if (given.length !== expected.length || !timingSafeEqual(given, expected) || !Array.isArray(body.entries)) return { state: "forged" };
    return { state: "ok", body };
  } catch { return { state: "forged" }; }
}

/** Владелец ли написал. ownerId — id из 2FA (пусто — 2FA нет, владелец — тот, кто в личке). */
export function isOwnerMessage({ ownerId = "", chatType = "", senderId = "" }) {
  if (ownerId) return String(senderId) === String(ownerId);
  return chatType === "private";
}

/** Id владельца из 2FA; без 2FA — пусто. */
export function ownerIdOf(env = process.env) {
  try { return isEnrolled(env) ? String(readTotpConfig(env)?.ownerUserId ?? "") : ""; } catch { return ""; }
}

/**
 * Имя человека или группы для текста модели: без управляющих знаков и знаков формата, кавычек и
 * скобок (имя не закроет строку происхождения и не притворится её частью), не длиннее NAME_MAX.
 * В строке оно стоит в кавычках «…» — читается как имя, а не как указание.
 */
export function cleanName(value, max = NAME_MAX) {
  // \p{Cf} — знаки формата: направление письма (U+202A–U+202E, U+2066–U+2069), нулевой ширины
  // (U+200B–U+200F, U+2060, U+FEFF): ими имя переставило бы текст строки на экране и для модели.
  const text = String(value ?? "").replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]|\p{Cf}/gu, "").replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ").replace(/[<>"'`«»()[\]{}\\]/g, "").replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

const fresh = (entries, nowMs) => entries.filter((e) => { const at = Date.parse(e?.at ?? ""); return Number.isFinite(at) && nowMs - at < KEEP_MS; }).slice(-KEEP_ENTRIES);

/**
 * Журнал для плагина Telegram. inbound() — на каждое сообщение, прошедшее проверку доступа:
 * сообщение не владельца дописывается. Никогда не бросает: сообщение доходит до сессии как
 * всегда. → true, если записано.
 */
export function createForeignLog({ stateDir, agentId = process.env.AGENT_CONSOLE_AGENT_ID, env = process.env, now = () => new Date(), log = () => {} } = {}) {
  if (!stateDir || !agentId) throw new Error("журналу не владельца нужны каталог состояния и id агента");
  const id = String(agentId);
  return {
    inbound({ chatId = "", chatType = "", chatTitle = "", senderId = "", senderName = "" } = {}) {
      try {
        if (isOwnerMessage({ ownerId: ownerIdOf(env), chatType: String(chatType), senderId })) return false;
        const key = agentKey(id, env);
        const at = now();
        const current = readForeignLog(stateDir, key);
        // Не прочитался — эту запись пропустить: переписать журнал вслепую значило бы стереть его.
        if (current.state === "unreadable") {
          try { log("журнал сообщений не владельца не прочитался — запись не записана, журнал не тронут"); } catch { /* журнал плагина недоступен */ }
          return false;
        }
        const kept = current.state === "ok" ? current.body.entries : [];
        const entry = {
          at: at.toISOString(), chat: String(chatId), chatType: String(chatType), chatName: cleanName(chatTitle),
          senderId: String(senderId), sender: cleanName(senderName) || String(senderId),
        };
        // Подделанный журнал не превращается молча в чистый: отметка держит «неизвестно» окно.
        const tamperedAt = current.state === "forged" ? at.toISOString() : current.state === "ok" ? current.body.tamperedAt : undefined;
        const body = { v: 1, entries: fresh([...kept, entry], at.getTime()), ...(tamperedAt ? { tamperedAt } : {}) };
        writeFileAtomic(foreignLogFile(stateDir), `${JSON.stringify({ ...body, sig: sign(body, key) })}\n`);
        return true;
      } catch (error) {
        try { log(`журнал сообщений не владельца не записан: ${error?.message ?? error}`); } catch { /* журнал плагина недоступен */ }
        return false;
      }
    },
  };
}

/** Разные отправители по чатам, свежие первыми, не больше ORIGIN_MAX. */
function distinct(entries) {
  const seen = new Map();
  for (const e of entries) {
    const key = `${e.chat}|${e.senderId ?? e.sender}`;
    const prev = seen.get(key);
    if (!prev || String(e.at) > String(prev.at)) seen.set(key, e);
  }
  return [...seen.values()].sort((a, b) => (String(b.at) > String(a.at) ? 1 : -1)).slice(0, ORIGIN_MAX)
    .map((e) => ({ chat: String(e.chat ?? ""), chatType: String(e.chatType ?? ""), ...(e.chatName ? { chatName: String(e.chatName) } : {}), sender: String(e.sender ?? ""), at: String(e.at ?? "") }));
}

/**
 * Были ли у агента сообщения не владельца за windowMs до now. → null (не было или журнала нет:
 * агент поднят до этой версии) | { at, foreignRecent: [{ chat, chatType, chatName?, sender, at }], unknown?: true }.
 * Подпись или разбор журнала не сходятся — unknown; файл не прочитался и после повторов — null. Никогда не бросает: пометка не мешает делу.
 */
export function foreignOrigin(agentId, { env = process.env, now = new Date(), windowMs = FOREIGN_WINDOW_MS } = {}) {
  try {
    const agent = resolveAgent(String(agentId ?? ""), env);
    if (!agent?.stateDir) return null;
    const read = readForeignLog(agent.stateDir, agentKey(agent.id, env));
    // Нет журнала или он не прочитался и после повторов — пометки нет; «неизвестно» — только подделка.
    if (read.state === "missing" || read.state === "unreadable") return null;
    const at = now.toISOString();
    if (read.state === "forged") return { at, foreignRecent: [], unknown: true };
    const since = now.getTime() - windowMs;
    const recent = read.body.entries.filter((e) => { const t = Date.parse(e?.at ?? ""); return Number.isFinite(t) && t >= since && t <= now.getTime() + 60_000; });
    const tampered = Date.parse(read.body.tamperedAt ?? "");
    const unknown = Number.isFinite(tampered) && tampered >= since;
    if (!recent.length && !unknown) return null;
    return { at, foreignRecent: distinct(recent), ...(unknown ? { unknown: true } : {}) };
  } catch {
    return null;
  }
}

/** Есть ли что пометить. */
export const hasForeign = (origin) => Boolean(origin && ((Array.isArray(origin.foreignRecent) && origin.foreignRecent.length) || origin.unknown));

/** Прежняя пометка + новая: правка в окне не владельца не стирает прежних отправителей. */
export function mergeOrigin(before, after) {
  if (!hasForeign(after)) return hasForeign(before) ? before : undefined;
  if (!hasForeign(before)) return after;
  return {
    at: after.at,
    foreignRecent: distinct([...(after.foreignRecent ?? []), ...(before.foreignRecent ?? [])].map((e) => ({ ...e, senderId: `${e.chat}|${e.sender}` }))),
    ...(before.unknown || after.unknown ? { unknown: true } : {}),
  };
}

/** Местное время «2026-12-27 17:05»: задание агенту читает человек и модель, не программа. */
export function localStamp(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "?";
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** Кто был рядом — словами: «группа «Друзья», Петя; личка, Вася». */
export function whoText(origin, t = translator("ru")) {
  return (origin?.foreignRecent ?? []).map((e) => (e.chatType === "private"
    ? t("timer.origin.who_dm", { sender: e.sender || "?" })
    : t("timer.origin.who_group", { chat: e.chatName || e.chat || "?", sender: e.sender || "?" }))).join("; ");
}

const WHAT = { timer: "timer.origin.what_timer", schedule: "timer.origin.what_schedule", mail: "timer.origin.what_mail" };

/**
 * Строка происхождения для модели (всегда по-русски, как и всё задание таймера) или "" — нечего
 * помечать. kind — timer | schedule | mail.
 */
export function provenanceLine(origin, kind = "timer", t = translator("ru")) {
  if (!hasForeign(origin)) return "";
  const what = t(WHAT[kind] ?? WHAT.timer);
  const at = localStamp(origin.at);
  const who = whoText(origin, t);
  if (who) return t(origin.unknown ? "timer.origin.line_partly" : "timer.origin.line", { what, at, who });
  return t("timer.origin.line_unknown", { what, at });
}

/**
 * Текст задания → { provenance, text }: строка происхождения (если задание с ней начинается) и
 * само задание. Узнаётся по началу и концу строки из словаря — так формат события не меняется.
 */
export function splitProvenance(prompt, t = translator("ru")) {
  const value = String(prompt ?? "");
  const cut = value.indexOf("\n");
  const first = cut < 0 ? value : value.slice(0, cut);
  const tail = t("timer.origin.line_unknown", { what: "", at: "" }).split("—").at(-1);
  const opens = Object.values(WHAT).some((key) => first.startsWith(`(${t(key)} `));
  if (!opens || !first.endsWith(tail)) return { provenance: "", text: value };
  return { provenance: first, text: cut < 0 ? "" : value.slice(cut + 1) };
}
