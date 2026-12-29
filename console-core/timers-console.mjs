// Доставка событий таймеров: отметка «доставлено», захват событий вводом в консоль и
// квитанции, забор событий слушателем, отказ и сбой ждущих, события для ввода в консоль.
// Одно событие — один доставщик. Часть таймеров панели (console-core/timers.mjs — корень,
// docs/ТАЙМЕРЫ.md).

import { existsSync, readdirSync, rmSync } from "node:fs";
import { isAbsolute, join } from "node:path";

import { writeFileAtomic } from "./fsutil.mjs";
import { TextError } from "./i18n.mjs";
import { isValidId } from "./ids.mjs";
import { agentKey, readInbox, record, verifyEvent } from "./timers-events.mjs";
import { readListener } from "./timers-presence.mjs";
import { formatPrompt } from "./timers-prompt.mjs";
import { mutate, timersDir, withStoreLock } from "./timers-store.mjs";
import { detailOf } from "./timers-text.mjs";

/** Отметка доставки — её ставит слушатель в сессии (или запасной путь панели). Повтор той же
 *  отметки (её повторяет супервизор, пока не убедится, что она записана) истории не дублирует. */
export function markDelivered(agentId, eventIds, { env = process.env, via = "hook", now = new Date() } = {}) {
  const ids = new Set(eventIds);
  return mutate(env, (data) => {
    recordDelivered(data, agentId, ids, via, now, env);
    for (const event of readInbox(agentId, env)) if (ids.has(event.id)) rmSync(event.path, { force: true });
  });
}

function recordDelivered(data, agentId, ids, via, now, env) {
  for (const timer of data.timers) {
    const last = timer.lastResult;
    if (timer.agent !== agentId || !ids.has(last?.eventId) || last.status === "delivered") continue;
    record(timer, { status: "delivered", at: now.toISOString(), eventId: last.eventId, scheduledFor: last.scheduledFor, via,
      ...detailOf(via === "hook" ? "timer.detail.delivered_hook" : "timer.detail.delivered_console") }, env);
  }
}

// --- одно событие — один доставщик ----------------------------------------------------------
//
// Событие доставляет либо слушатель (хук сессии, роутер чатов), либо супервизор вводом в
// консоль — не оба. Ввод в консоль идёт секунды (у будильника Windows — до минуты: замок
// консоли), и слушатель, оживший за это время, доставил бы то же событие второй раз. Поэтому
// супервизор до ввода захватывает события (claimConsole), а слушатель берёт только
// незахваченные (takeEvents); то и другое — под замком хранилища.
//
// Отметка — в самом файле события, поле `console` (вне подписи: его пишет супервизор):
// { at, receipt?, typed? }. Она же — квитанция ввода по событию: набранное событие второй раз
// не набирается, в каком бы наборе оно ни оказалось (строка несёт все ждущие события разом, и
// набор после перезапуска супервизора и нового события — другой). Состояние события:
//   typed   — набрано: typed (служба Linux и macOS) или квитанция будильника на диске
//             (receipt, Windows); его только отмечают доставленным;
//   pending — захвачено меньше CONSOLE_CLAIM_MS назад: ввод в работе, слушатель его не берёт;
//   null    — свободно: отметки нет, или захват протух (супервизор упал посреди попытки).
// Будильник Windows не печатает позже срока typeBefore, который выдаёт захват: так протухший
// захват никогда не совпадает с вводом, который ещё идёт.
export const CONSOLE_CLAIM_MS = 5 * 60_000;
const CONSOLE_TYPE_MARGIN_MS = 60_000;
const RECEIPT_MAX = 1024;

export function consoleState(event, now = Date.now()) {
  const mark = event?.console;
  if (!mark || typeof mark !== "object") return null;
  if (mark.typed === true) return "typed";
  if (receiptPathOk(mark.receipt) && existsSync(mark.receipt)) return "typed";
  const at = Date.parse(mark.at);
  return Number.isFinite(at) && Math.abs(now - at) < CONSOLE_CLAIM_MS ? "pending" : null;
}

// Квитанция — локальный абсолютный путь: поле не подписано, и сетевой путь (\\server\…)
// заставил бы проверку ходить в сеть.
function receiptPathOk(path) {
  return typeof path === "string" && path.length > 0 && path.length <= RECEIPT_MAX && isAbsolute(path) && !/^[\\/]{2}/.test(path);
}

function rewriteEvent(event, mark) {
  const { path, ...stored } = event;
  if (mark) stored.console = mark; else delete stored.console;
  writeFileAtomic(path, JSON.stringify(stored));
}

/** Захват событий для ввода в консоль: все или ни одного (строка несёт их разом). Нет в ящике
 *  или уже у кого-то — false. receipt — квитанция будильника (Windows). Возвращает
 *  { claimed, typeBefore } — позже typeBefore печатать нельзя. */
export function claimConsole(agentId, eventIds, { env = process.env, receipt = "", now = new Date() } = {}) {
  const ids = [...new Set(eventIds)];
  if (receipt && !receiptPathOk(receipt)) throw new TextError("timer.error.bad_receipt");
  return withStoreLock(env, () => {
    const inbox = new Map(readInbox(agentId, env).map((e) => [e.id, e]));
    const events = ids.map((id) => inbox.get(id));
    if (!ids.length || events.some((e) => !e || consoleState(e, now.getTime()) !== null)) return { claimed: false };
    for (const event of events) rewriteEvent(event, { at: now.toISOString(), ...(receipt ? { receipt } : {}) });
    return { claimed: true, typeBefore: new Date(now.getTime() + CONSOLE_CLAIM_MS - CONSOLE_TYPE_MARGIN_MS).toISOString() };
  });
}

/** Набрано (служба Linux и macOS): квитанция — в самих событиях, переживает перезапуск службы. */
export function markConsoleTyped(agentId, eventIds, { env = process.env, now = new Date() } = {}) {
  const ids = new Set(eventIds);
  withStoreLock(env, () => {
    for (const event of readInbox(agentId, env)) if (ids.has(event.id)) rewriteEvent(event, { ...event.console, at: now.toISOString(), typed: true });
  });
}

/** Попытка ввода не удалась: события снова свободны — их возьмёт слушатель или следующая
 *  попытка. Набранные не трогаются. */
export function releaseConsole(agentId, eventIds, { env = process.env, now = new Date() } = {}) {
  const ids = new Set(eventIds);
  withStoreLock(env, () => {
    for (const event of readInbox(agentId, env)) {
      if (ids.has(event.id) && event.console && consoleState(event, now.getTime()) !== "typed") rewriteEvent(event, null);
    }
  });
}

/** Слушатель забирает события (проверенные им): только те, что ещё в ящике и не у ввода в
 *  консоль. hand(events) — доставка под тем же замком; false — не доставлено, события
 *  остаются. Возвращает забранные. */
export function takeEvents(agentId, events, { env = process.env, via = "hook", now = new Date(), hand = () => true } = {}) {
  return mutate(env, (data) => {
    const inbox = new Map(readInbox(agentId, env).map((e) => [e.id, e]));
    const free = events.filter((e) => inbox.has(e.id) && consoleState(inbox.get(e.id), now.getTime()) === null);
    if (!free.length || !hand(free)) return [];
    recordDelivered(data, agentId, new Set(free.map((e) => e.id)), via, now, env);
    for (const event of free) rmSync(inbox.get(event.id).path, { force: true });
    return free;
  });
}

/** Доставлять некуда: чат неизвестен (unknown) или больше не допущен (gone). */
export function rejectEvents(agentId, eventIds, reason, { env = process.env, now = new Date() } = {}) {
  const ids = new Set(eventIds);
  const detail = reason === "gone" ? detailOf("timer.detail.chat_gone") : detailOf("timer.detail.chat_unknown");
  return mutate(env, (data) => {
    for (const timer of data.timers) {
      if (timer.agent !== agentId || !ids.has(timer.lastResult?.eventId)) continue;
      record(timer, { status: "failed", at: now.toISOString(), eventId: timer.lastResult.eventId, scheduledFor: timer.lastResult.scheduledFor, ...detail }, env);
    }
    for (const event of readInbox(agentId, env)) if (ids.has(event.id)) rmSync(event.path, { force: true });
  });
}

/** Супервизор отказался поднять агента (замок, доступ, изоляция, нет токена): ждущие
 *  его срабатывания — сбой с причиной, а не тихая «очередь» до истечения срока. */
export function failPending(agentId, reason, { env = process.env, now = new Date() } = {}) {
  // Причину присылает супервизор готовым текстом; без неё — своя фраза.
  const given = String(reason ?? "").trim().slice(0, 300);
  const detail = given ? { detail: given } : detailOf("timer.detail.not_started");
  return mutate(env, (data) => {
    const pending = new Set(readInbox(agentId, env).map((e) => e.id));
    let failed = 0;
    for (const timer of data.timers) {
      if (timer.agent !== agentId || timer.lastResult?.status !== "queued" || !pending.has(timer.lastResult.eventId)) continue;
      record(timer, { status: "failed", at: now.toISOString(), eventId: timer.lastResult.eventId, scheduledFor: timer.lastResult.scheduledFor, ...detail }, env);
      failed++;
    }
    for (const event of readInbox(agentId, env)) rmSync(event.path, { force: true });
    return failed;
  });
}

/** Для ввода в консоль: eventIds и prompt — свободные события, которые ждут дольше
 *  `olderThanMs` у агента без живого слушателя; typed — уже набранные (квитанция в событии),
 *  их только отметить доставленными — и у агента со слушателем: он набранное не берёт;
 *  pending — захваченные вводом, который ещё идёт. */
export function staleEvents({ env = process.env, now = new Date(), olderThanMs = 60_000 } = {}) {
  const root = join(timersDir(env), "inbox");
  if (!existsSync(root)) return [];
  const out = [];
  const t = now.getTime();
  for (const agentId of readdirSync(root)) {
    if (!isValidId(agentId)) continue;
    const inbox = readInbox(agentId, env);
    if (!inbox.length) continue;
    const key = agentKey(agentId, env);
    const events = inbox.filter((e) => verifyEvent(e, key));
    const typed = events.filter((e) => consoleState(e, t) === "typed").map((e) => e.id);
    const listening = readListener(agentId, env)?.alive;   // слушатель жив — он и доставит
    const pending = events.filter((e) => consoleState(e, t) === "pending").map((e) => e.id);
    const free = listening ? [] : events.filter((e) => consoleState(e, t) === null && t - Date.parse(e.createdAt) >= olderThanMs);
    if (typed.length || free.length || pending.length) out.push({ agent: agentId, eventIds: free.map((e) => e.id), prompt: free.length ? formatPrompt(free) : "", typed, pending });
  }
  return out;
}
