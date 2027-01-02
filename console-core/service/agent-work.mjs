// Работа агента, о которой Telegram уже не скажет: принятые сообщения, письма таймеров, срок расписания
// Codex. Два вопроса — два ответа: можно ли усыпить (pendingWork) и пора ли поднять лежащего (wakingWork).
// Одни на три системы: зовут служба Linux и macOS, решатель Windows и — через pending-work.mjs — супервизор.
import { readdirSync } from "node:fs";
import { join } from "node:path";

import { localTimeZone, nextRun } from "../cron-schedule.mjs";
import { chatsDirOf, routerDirOf } from "../engines.mjs";
import { readJsonOptional } from "../fsutil.mjs";
import { stoppedAt } from "../operator-stop.mjs";
import { SUPERVISOR_POLICY } from "../supervisor-policy.mjs";
import { readInbox } from "../timers.mjs";
import { harnessOf, pathEngineOf } from "./fleet.mjs";

// Мост Codex сам выполнит задание, но должен успеть подняться к сроку.
const CODEX_LEAD_MS = SUPERVISOR_POLICY.schedule.codexLeadMinutes * 60_000;
const namesIn = (dir) => {
  try { return readdirSync(dir); } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
};

/**
 * Что ждёт агента на диске: accepted — принятое, но не начатое; due — подошедшие сроки расписания Codex:
 * at — срок (мс), до него осталось не больше запаса на подъём, cron — само задание, если оно повторяется;
 * unread — часть файлов не прочиталась (занят, испорчен).
 * Нечитаемое не мешает увидеть остальное.
 */
function readWork(agent, { env, now }) {
  const found = { accepted: false, due: [], unread: false };
  const look = (read) => {
    try { read(); } catch { found.unread = true; } // причину решает вопрос: для сна это «есть», для подъёма — «неизвестно»
  };
  if (harnessOf(agent) === "codex") {
    look(() => {
      const state = readJsonOptional(join(agent.stateDir, "state", "state.json"));
      if (state?.queuedInputs?.length || state?.startingInput) found.accepted = true;
    });
    look(() => {
      const schedule = readJsonOptional(join(agent.stateDir, "state", "schedule.json"));
      // Просроченное по сроку жизни задание мост просто удалит.
      const crons = (schedule?.crons ?? []).filter((c) => !(Date.parse(c.expiresAt) <= now)).map((cron) => ({ at: Date.parse(cron.nextRunAt), cron }));
      const wakeups = (schedule?.wakeups ?? []).map((w) => ({ at: Date.parse(w.runAt) }));
      found.due = [...crons, ...wakeups].filter(({ at }) => at - CODEX_LEAD_MS <= now);
    });
    return found;
  }
  look(() => { if (namesIn(join(routerDirOf(agent.stateDir, pathEngineOf(agent)), "unsaved")).some((name) => name.endsWith(".json"))) found.accepted = true; });
  look(() => { if (readInbox(agent.name, env).length) found.accepted = true; });
  const chats = chatsDirOf(agent.stateDir, pathEngineOf(agent));
  look(() => {
    for (const chat of namesIn(chats)) look(() => {
      const queue = join(chats, chat, "queue");
      for (const name of namesIn(queue)) {
        if (found.accepted) return;
        // Контекст группы хода не начинает: ради него не будят.
        if (/^\d{14}\.json$/.test(name)) look(() => { if (!readJsonOptional(join(queue, name))?.contextOnly) found.accepted = true; });
      }
    });
  });
  return found;
}

/** Есть ли работа, с которой спать нельзя. Не прочиталось — «есть»: усыплённого с ней Telegram не разбудит. */
export function pendingWork(agent, { env = process.env, now = Date.now() } = {}) {
  const { accepted, due, unread } = readWork(agent, { env, now });
  return accepted || due.length > 0 || unread;
}

/**
 * Наступил ли после остановки (мс) срок задания, подошедшего раньше неё: у повторяющегося следующий срок —
 * по его же расписанию, nextRunAt на диске передвинет только мост. Без запаса на подъём: поднятый мост
 * просроченное выполнит сразу, и поднятый заранее выполнил бы его ещё раз, в сам срок.
 */
const cameAfter = (cron, stopped, now) => nextRun(String(cron.expression), cron.timezone || localTimeZone(), new Date(stopped)).getTime() <= now;

/**
 * Поднимать ли лежащего ради работы на диске: "work" — ждёт принятая, "due" — подходит срок расписания,
 * "none" — незачем, "unknown" — не прочиталось (поднимать вслепую незачем: агент упёрся бы в то же).
 * Остановленного человеком (operator-stop.mjs) принятое раньше не поднимает; срок, наступающий
 * после остановки, — поднимает, как и новое сообщение.
 */
export function wakingWork(agent, { env = process.env, now = Date.now() } = {}) {
  const { accepted, due, unread } = readWork(agent, { env, now });
  if (!accepted && !due.length) return unread ? "unknown" : "none";
  let unclear = unread;
  try {
    const stopped = stoppedAt(agent);
    if (stopped === null) return accepted ? "work" : "due";
    for (const { at, cron } of due) {
      if (at > stopped) return "due";
      // Негодное выражение — дело этого задания: остальным сроком оно не помеха.
      try { if (cron && cameAfter(cron, stopped, now)) return "due"; } catch { unclear = true; }
    }
  } catch { return "unknown"; } // остановлен ли он человеком, не узнать
  return unclear ? "unknown" : "none";
}
