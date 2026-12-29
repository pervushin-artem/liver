// Операции с таймерами: кто вызывает (агент, чат, оператор) и что ему видно, список,
// завести, изменить, удалить. Часть таймеров панели (console-core/timers.mjs — корень,
// docs/ТАЙМЕРЫ.md).

import { randomBytes } from "node:crypto";
import { rmSync } from "node:fs";

import { recordEvent } from "./agent-history.mjs";
import { foreignOrigin, hasForeign, mergeOrigin } from "./foreign-log.mjs";
import { TextError } from "./i18n.mjs";
import { isMailEvent, readInbox, record } from "./timers-events.mjs";
import { AGENT_LIMITS, OPERATOR_LIMITS, computeNext, isoOrNull, validateSchedule } from "./timers-schedule.mjs";
import { loadTimers, mutate, resolveAgent } from "./timers-store.mjs";
import { detailOf } from "./timers-text.mjs";

export const OFFLINE_POLICIES = ["skip", "start"];
// --- контроль доступа ---------------------------------------------------------------
//
// Кто вызывает. Лаунчер ставит сессии агента AGENT_CONSOLE_AGENT_ID, и всё, что агент
// запускает, его наследует: такой вызов — «агент», он видит и меняет только СВОИ
// таймеры. Без переменной — оператор (панели, консоль человека).
// Предел честно: переменную агент может снять командой оболочки — все работают под
// одной учётной записью Windows (см. «Безопасность и изоляция»). Это защита от
// ошибки агента, а не от намеренного обхода; граница от чужого человека — отдельная
// учётная запись.
export function callerFromEnv(env = process.env) {
  const self = String(env.AGENT_CONSOLE_AGENT_ID ?? "").trim();
  if (!self) return { kind: "operator" };
  // В режиме «сессия на чат» роутер называет чат сессии. Сессия чата (кроме лички
  // владельца) видит и меняет только таймеры своего чата: иначе группа переписала бы
  // задание владельца (F16, 01.12.2026).
  const chat = String(env.AGENT_CONSOLE_CHAT_KEY ?? "").trim();
  return { kind: "agent", agentId: self, ...(chat ? { chat, chatOwner: env.AGENT_CONSOLE_CHAT_OWNER === "1" } : {}) };
}

function maySee(caller, timer) {
  if (caller.kind !== "agent") return true;
  return timer.agent === caller.agentId && (!caller.chat || caller.chatOwner || timer.chat === caller.chat);
}

// Откуда задание: ключ чата, OPERATOR_CHAT (панель) или UNKNOWN_CHAT — его завёл агент, а
// из какого чата, неизвестно. Действует только в режиме «сессия на чат».
export const OPERATOR_CHAT = "operator";
export const UNKNOWN_CHAT = "unknown";
const chatOfCaller = (caller) => (caller.kind === "agent" ? caller.chat : OPERATOR_CHAT);
const chatOfTimer = (timer) => timer.chat ?? (timer.createdBy === "operator" ? OPERATOR_CHAT : UNKNOWN_CHAT);

/** Чат каждого события — из его таймера. В само событие чат не пишется: планировщик и
 *  слушатели обновляются не одновременно, и новый формат подписи оборвал бы доставку. */
export function chatsOfEvents(agentId, events, env = process.env) {
  const timers = new Map(loadTimers(env).timers.filter((t) => t.agent === agentId).map((t) => [t.id, t]));
  // Сообщение коллеги по проекту (agent-mail.mjs) — в личку владельца: там агент работает на него.
  return new Map(events.map((e) => [e.id, isMailEvent(e) ? OPERATOR_CHAT : timers.has(e.timerId) ? chatOfTimer(timers.get(e.timerId)) : UNKNOWN_CHAT]));
}

function limitsFor(caller) { return caller.kind === "agent" ? AGENT_LIMITS : OPERATOR_LIMITS; }

function assertMayTouch(caller, agentId) {
  if (caller.kind === "agent" && caller.agentId !== agentId) {
    throw new TextError("timer.error.foreign_agent", { agent: caller.agentId, other: agentId });
  }
}

export function findTimer(data, id, caller) {
  const timer = data.timers.find((t) => t.id === id);
  // Чужой таймер для агента «не существует»: так он не узнаёт и чужие id.
  if (!timer || !maySee(caller, timer)) throw new TextError("timer.error.no_timer", { id });
  return timer;
}

// --- операции ------------------------------------------------------------------------

// field — prompt | title: ключи timer.error.<field>_empty и timer.error.<field>_too_long.
function cleanText(value, max, field) {
  // Управляющие знаки — пробел (переводы строк остаются): текст задания позже может
  // набираться в консоль агента, где одиночный \r — это Enter.
  const text = String(value ?? "").replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029]/g, " ").trim();
  if (!text) throw new TextError(`timer.error.${field}_empty`);
  if (text.length > max) throw new TextError(`timer.error.${field}_too_long`, { max });
  return text;
}

/** Имя таймера по умолчанию — начало задания. */
const defaultTitle = (prompt) => prompt.split("\n")[0].slice(0, 60);

function newTimerId(data) {
  for (;;) {
    const id = `t-${randomBytes(4).toString("hex")}`;
    if (!data.timers.some((t) => t.id === id)) return id;
  }
}

export function listTimers({ env = process.env, caller = callerFromEnv(env), agent } = {}) {
  const data = loadTimers(env);
  return data.timers.filter((t) => maySee(caller, t) && (!agent || t.agent === agent));
}

// origin — кто, кроме владельца, писал агенту за полчаса до вызова (foreign-log.mjs): таймер,
// заведённый агентом в такой момент, помечается, и при срабатывании модель это видит.
// Владельцу (панель) пометка не нужна: он завёл таймер сам.
const originOfCaller = (caller, env, now) => (caller.kind === "agent" ? foreignOrigin(caller.agentId, { env, now }) : null);

export function addTimer(input, { env = process.env, caller = callerFromEnv(env), now = new Date(), origin = originOfCaller(caller, env, now) } = {}) {
  const agentId = String(input.agent ?? (caller.kind === "agent" ? caller.agentId : "")).trim();
  assertMayTouch(caller, agentId);
  const agent = resolveAgent(agentId, env);
  if (!agent) throw agentId ? new TextError("timer.error.no_agent", { agent: agentId }) : new TextError("timer.error.no_agent_given");
  const limits = limitsFor(caller);
  const schedule = validateSchedule(input.schedule, limits);
  if (schedule.kind === "interval" && !schedule.anchor) schedule.anchor = now.toISOString();
  const prompt = cleanText(input.prompt, limits.maxPromptLength, "prompt");
  const whenOffline = input.whenOffline ?? "skip";
  if (!OFFLINE_POLICIES.includes(whenOffline)) throw new TextError("timer.error.bad_offline");
  const until = isoOrNull(input.until, "timer.error.bad_until");

  const added = mutate(env, (data) => {
    if (data.timers.filter((t) => t.agent === agentId).length >= limits.maxTimers) {
      throw new TextError("timer.error.too_many", { max: limits.maxTimers });
    }
    const timer = {
      id: newTimerId(data),
      agent: agentId,
      title: input.title && String(input.title).trim() ? cleanText(input.title, 120, "title") : defaultTitle(prompt),
      schedule,
      prompt,
      enabled: input.enabled !== false,
      until,
      whenOffline,
      createdAt: now.toISOString(),
      createdBy: caller.kind === "agent" ? `agent:${caller.agentId}` : "operator",
      ...(caller.chat ? { chat: caller.chat } : {}),
      ...(hasForeign(origin) ? { origin } : {}),
      updatedAt: now.toISOString(),
      nextFireAt: computeNext(schedule, new Date(now.getTime() - 1)).toISOString(),
      lastFiredAt: null,
      lastResult: null,
    };
    // Интервал без явного начала отсчёта стартует «от сейчас»: первый срок — через
    // интервал, а не немедленно (иначе каждое создание будило бы агента сразу).
    if (schedule.kind === "interval" && !input.schedule?.anchor) {
      timer.nextFireAt = computeNext(schedule, now).toISOString();
    }
    data.timers.push(timer);
    return timer;
  });
  noteTimer(added, "added", caller, env, now);
  return added;
}

/** Таймер заведён, убран, на паузе — в историю агента (console-core/agent-history.mjs). */
function noteTimer(timer, change, caller, env, now = new Date()) {
  recordEvent(timer.agent, "timer", { change, title: timer.title, by: caller.kind === "agent" ? "agent" : "owner" }, { env, now });
}

export function updateTimer(id, changes, { env = process.env, caller = callerFromEnv(env), now = new Date(), origin = originOfCaller(caller, env, now) } = {}) {
  const limits = limitsFor(caller);
  let wasEnabled = null;
  let before = "";
  // Что считается «изменён» в истории: сами поля, а не то, что форма их прислала.
  // Точка отсчёта интервала (anchor) форма не присылает — её смена не правка.
  const editable = (t) => JSON.stringify([{ ...t.schedule, anchor: undefined }, t.prompt, t.title, t.until ?? null, t.whenOffline ?? null]);
  const updated = mutate(env, (data) => {
    const timer = findTimer(data, id, caller);
    wasEnabled = timer.enabled;
    before = editable(timer);
    if (changes.agent !== undefined && changes.agent !== timer.agent) throw new TextError("timer.error.agent_fixed");
    let rescheduled = false;
    if (changes.schedule !== undefined) {
      const schedule = validateSchedule(changes.schedule, limits);
      if (schedule.kind === "interval" && !schedule.anchor) schedule.anchor = now.toISOString();
      timer.schedule = schedule;
      rescheduled = true;
    }
    // Сохранивший текст задания берёт таймер с неизвестным чатом себе. Чужой чат такого
    // таймера не видит.
    if (changes.prompt !== undefined) timer.prompt = cleanText(changes.prompt, limits.maxPromptLength, "prompt");
    if (changes.prompt !== undefined && !timer.chat && chatOfCaller(caller)) {
      // Ждущее событие — с прежним, непроверенным текстом: под новым чатом ему не уйти.
      const stale = chatOfTimer(timer) === UNKNOWN_CHAT ? readInbox(timer.agent, env).filter((e) => e.timerId === timer.id) : [];
      for (const event of stale) rmSync(event.path, { force: true });
      if (stale.some((e) => e.id === timer.lastResult?.eventId)) {
        record(timer, { status: "failed", at: now.toISOString(), eventId: timer.lastResult.eventId, scheduledFor: timer.lastResult.scheduledFor, ...detailOf("timer.detail.chat_unknown") }, env);
      }
      timer.chat = chatOfCaller(caller);
    }
    // Пустое имя — начало задания, как при создании.
    if (changes.title !== undefined) timer.title = String(changes.title ?? "").trim() ? cleanText(changes.title, 120, "title") : defaultTitle(timer.prompt);
    // Правка задания агентом (не пауза), когда рядом писали не владельцы, — к пометке; владелец, сохранивший
    // текст задания в панели, его проверил — пометка снимается.
    if (caller.kind === "agent" && ["schedule", "prompt", "title", "until", "whenOffline"].some((k) => changes[k] !== undefined)) {
      const merged = mergeOrigin(timer.origin, origin);
      if (merged) timer.origin = merged;
    } else if (changes.prompt !== undefined) delete timer.origin;
    if (changes.until !== undefined) { timer.until = isoOrNull(changes.until, "timer.error.bad_until"); rescheduled = true; }
    if (changes.whenOffline !== undefined) {
      if (!OFFLINE_POLICIES.includes(changes.whenOffline)) throw new TextError("timer.error.bad_offline");
      timer.whenOffline = changes.whenOffline;
    }
    if (changes.enabled !== undefined) {
      const enable = Boolean(changes.enabled);
      // Возобновлённый таймер не «догоняет» время паузы: следующий срок — от сейчас.
      if (enable && !timer.enabled) rescheduled = true;
      timer.enabled = enable;
    }
    if (rescheduled) {
      timer.nextFireAt = computeNext(timer.schedule, now).toISOString();
      // Новый срок окончания или расписание снимают отметку «закончился».
      if (timer.lastResult?.status === "finished") timer.lastResult = null;
    }
    timer.updatedAt = now.toISOString();
    return timer;
  });
  const toggled = updated.enabled !== wasEnabled;
  const other = editable(updated) !== before;
  if (toggled) noteTimer(updated, updated.enabled ? "resumed" : "paused", caller, env, now);
  if (other) noteTimer(updated, "changed", caller, env, now);
  return updated;
}

export function deleteTimer(id, { env = process.env, caller = callerFromEnv(env) } = {}) {
  const removed = mutate(env, (data) => {
    const timer = findTimer(data, id, caller);
    data.timers = data.timers.filter((t) => t.id !== id);
    for (const event of readInbox(timer.agent, env)) if (event.timerId === id) rmSync(event.path, { force: true });
    return timer;
  });
  noteTimer(removed, "removed", caller, env);
  return removed;
}
