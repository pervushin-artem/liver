// Срабатывание таймеров: адаптеры доставки по движку, тик планировщика, «запустить сейчас»,
// просьбы поднять агента. Часть таймеров панели (console-core/timers.mjs — корень,
// docs/ТАЙМЕРЫ.md).

import { existsSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";

import { isPaused, pausedWithin, readPause } from "./agent-pause.mjs";
import { ScheduleStore } from "./schedule-store.mjs";
import { knownEngine } from "./engines.mjs";
import { registryOrNull } from "./config.mjs";
import { readJsonOrDefault, writeFileAtomic } from "./fsutil.mjs";
import { TextError } from "./i18n.mjs";
import { isValidId } from "./ids.mjs";
import { pidAlive } from "./platform/processes.mjs";
import { consoleState } from "./timers-console.mjs";
import { readInbox, record, writeEvent } from "./timers-events.mjs";
import { callerFromEnv, findTimer } from "./timers-ops.mjs";
import { readListener, sleepersOnce } from "./timers-presence.mjs";
import { formatPrompt, withProvenance } from "./timers-prompt.mjs";
import { computeNext, timerEnded } from "./timers-schedule.mjs";
import { mutate, resolveAgent, startRequestFile, timersDir } from "./timers-store.mjs";
import { detailOf, errorPhrase } from "./timers-text.mjs";

// Сколько ждать доставки события, прежде чем признать её несостоявшейся. Тридцать
// минут покрывают и подъём спящего агента, и долгий ход занятого.
export const DELIVERY_GIVE_UP_MS = 30 * 60_000;
// Адаптеры доставки по движку. Каждый отвечает: где агент сейчас, как передать ему событие и
// как забрать событие, которого он ещё не взял (withdraw). Новый движок — новый адаптер, остальное не меняется.
// sleepers в status — список спящих, общий на проход по агентам (sleepersOnce).
export const adapters = {
  claude: {
    status(agent, env, now, sleepers = sleepersOnce(env, now)) {
      const listener = readListener(agent.id, env);
      if (listener?.alive && listener.sessionAlive) return { state: "online", listening: true };
      // Сессия жива, а слушателя нет: поднята до появления таймеров или хук отказал.
      // Событие ставим в очередь — консольная панель доставит его вводом в консоль.
      if (listener?.sessionAlive) return { state: "online", listening: false };
      const botPid = Number(safeRead(join(agent.stateDir, "bot.pid")).trim());
      if (pidAlive(botPid)) return { state: "online", listening: false };
      if (sleepers().includes(agent.id)) return { state: "sleeping" };
      return { state: "offline" };
    },
    deliver(agent, event, env) {
      return writeEvent(agent.id, event, env)
        ? { status: "queued", ...detailOf("timer.detail.queued") }
        : { status: "queued", ...detailOf("timer.detail.already_queued") };
    },
    withdraw(agent, eventId, env) {
      for (const event of readInbox(agent.id, env)) if (event.id === eventId) rmSync(event.path, { force: true });
    },
  },
  codex: {
    // У Codex свой мост и своё расписание на диске (state\schedule.json): разовое
    // пробуждение «сейчас» мост выполнит сам, а если он выключен — выполнит при
    // подъёме (его планировщик догоняет просроченное), и панель поднимает спящий мост
    // к сроку уже сейчас. Поэтому событие передаётся сразу, без своей очереди.
    status(agent, env, now, sleepers = sleepersOnce(env, now)) {
      const pid = Number(String(safeRead(join(agent.stateDir, "state", "bridge.pid"))).trim());
      if (pidAlive(pid)) return { state: "online", listening: true };
      // Спящий — не «выключен»: иначе его таймер с whenOffline=skip пропускался бы, а письмо
      // коллеги отвечало «не запущен». Список спящих — от панели, как у Claude.
      if (sleepers().includes(agent.id)) return { state: "sleeping" };
      return { state: "offline" };
    },
    deliver(agent, event) {
      // Хранилищем самого моста, а не своей копией формата: разойтись с ним молча
      // значило бы пробуждения, которых мост не видит. Повтор с тем же
      // idempotencyKey второго пробуждения не создаёт. Правка — под замком файла
      // расписания (schedule-store.mjs): запись моста в ту же миллисекунду его не затрёт.
      const store = new ScheduleStore(join(agent.stateDir, "state"));
      const { created } = store.addWakeup({ owner: "panel-timers", prompt: formatPrompt([event]), runAt: event.createdAt, idempotencyKey: event.id });
      return { status: "delivered", ...detailOf(created ? "timer.detail.codex_passed" : "timer.detail.codex_already") };
    },
    withdraw(agent, eventId) {
      const store = new ScheduleStore(join(agent.stateDir, "state"));
      for (const { wakeupId, idempotencyKey } of store.listWakeups("panel-timers")) if (idempotencyKey === eventId) store.removeWakeup({ owner: "panel-timers", wakeupId });
    },
  },
};

function safeRead(path) { try { return readFileSync(path, "utf8"); } catch { return ""; } }

/** Где агент сейчас для таймеров: "online" | "sleeping" | "offline"; null — движок без адаптера. */
export function agentWhere(agent, { env = process.env, now = new Date(), adapterSet = adapters, sleepers } = {}) {
  const adapter = agent ? adapterSet[knownEngine(agent.engine)?.harness ?? agent.engine] : null;
  if (!adapter || !agent.stateDir) return null;
  try { return adapter.status(agent, env, now, sleepers).state; } catch { return null; }
}

// --- тик планировщика ---------------------------------------------------------------------------
//
// Догон после простоя: просроченный таймер срабатывает ОДИН раз, следующий срок
// считается от «сейчас». Компьютер, выключенный на ночь, не будит утром агента
// восемью часовыми заданиями подряд.
//
// Дубль исключён дважды: срок сдвигается под замком ДО доставки, а событие с тем же
// id (таймер + срок) второй раз не создаётся.
//
// Пауза агентов (agent-pause.mjs): пока она стоит, обход ничего не делает — пришедшие сроки
// ждут и после снятия срабатывают по разу тем же догоном; время паузы не идёт в срок доставки.
export function tick({ env = process.env, now = new Date(), adapterSet = adapters, pause = readPause(env) } = {}) {
  const summary = { fired: [], skipped: [], failed: [], finished: [], startRequests: [], unclear: [] };
  if (isPaused(pause)) return summary;
  const age = (iso) => now.getTime() - Date.parse(iso) - pausedWithin(pause, Date.parse(iso), now.getTime());
  // Расписание, которое не разбирается, — в историю один раз, а не каждый обход.
  const badSchedule = (timer, error) => {
    const why = detailOf("timer.detail.bad_schedule", { error: errorPhrase(error) });
    if (timer.lastResult?.status === "failed" && timer.lastResult.detail === why.detail) return;
    record(timer, { status: "failed", at: now.toISOString(), ...why }, env);
  };
  let config; // реестр — один раз на обход и только когда есть что запускать
  const registry = () => (config ??= registryOrNull(env));
  const sleepers = sleepersOnce(env, now);
  mutate(env, (data) => {
    for (const timer of data.timers) {
      if (!timer.enabled) continue;
      if (timer.lastResult?.status === "finished") continue;
      const due = Date.parse(timer.nextFireAt);
      if (!Number.isFinite(due)) {
        try { timer.nextFireAt = computeNext(timer.schedule, now).toISOString(); } catch (error) {
          badSchedule(timer, error);
        }
        continue;
      }
      if (timer.until && due > Date.parse(timer.until)) {
        record(timer, { status: "finished", at: now.toISOString(), ...detailOf("timer.detail.until_reached") }, env);
        summary.finished.push(timer.id);
        continue;
      }
      if (due > now.getTime()) continue;

      const scheduledFor = new Date(due).toISOString();
      try { timer.nextFireAt = computeNext(timer.schedule, now).toISOString(); }
      catch (error) {
        badSchedule(timer, error);
        continue;
      }
      timer.lastFiredAt = now.toISOString();
      const outcome = fire(timer, scheduledFor, { env, now, adapterSet, config: registry(), sleepers });
      summary[outcome.bucket].push(timer.id);
      if (outcome.startRequest) summary.startRequests.push(timer.agent);
    }

    // Недоставленное за отведённое время — громко, а не вечной «очередью».
    for (const timer of data.timers) {
      const result = timer.lastResult;
      if (result?.status !== "queued" || !result.eventId) continue;
      if (age(result.at) < DELIVERY_GIVE_UP_MS) continue;
      record(timer, { status: "failed", at: now.toISOString(), eventId: result.eventId, scheduledFor: result.scheduledFor,
        ...detailOf("timer.detail.gave_up", {
          minutes: DELIVERY_GIVE_UP_MS / 60_000,
          reason: result.detailKey ? { key: result.detailKey, params: result.detailParams } : String(result.detail ?? ""),
        }) }, env);
      summary.failed.push(timer.id);
    }
    // Протухшие события убираем из очереди: поднятый через сутки агент не должен
    // получить пачку вчерашних заданий. С неясным исходом ввода — сразу (timers-console.mjs).
    const root = join(timersDir(env), "inbox");
    if (existsSync(root)) {
      for (const agentId of readdirSync(root)) {
        for (const event of readInbox(agentId, env)) {
          if (consoleState(event, now.getTime()) === "unclear") {
            const timer = data.timers.find((t) => t.agent === agentId && t.lastResult?.eventId === event.id && t.lastResult.status === "queued");
            if (timer) {
              record(timer, { status: "failed", at: now.toISOString(), eventId: event.id, scheduledFor: timer.lastResult.scheduledFor, ...detailOf("timer.detail.console_unclear") }, env);
              summary.failed.push(timer.id);
            }
            summary.unclear.push(`${agentId}/${event.id}`); // у письма таймера нет: о нём скажет журнал планировщика
            rmSync(event.path, { force: true });
          } else if (!Number.isFinite(Date.parse(event.createdAt)) || age(event.createdAt) >= DELIVERY_GIVE_UP_MS) rmSync(event.path, { force: true });
        }
      }
    }
  });
  return summary;
}

function fire(timer, scheduledFor, { env, now, adapterSet, config, sleepers, manual = false }) {
  const agent = resolveAgent(timer.agent, env, { config });
  const base = { at: now.toISOString(), scheduledFor, manual };
  if (!agent) {
    record(timer, { ...base, status: "failed", ...detailOf("timer.detail.agent_gone") }, env);
    return { bucket: "failed" };
  }
  if (!agent.enabled) {
    record(timer, { ...base, status: "skipped", ...detailOf("timer.detail.agent_disabled") }, env);
    return { bucket: "skipped" };
  }
  const adapter = adapterSet[knownEngine(agent.engine)?.harness ?? agent.engine]; // адаптер — ведущего: local доставляется как Codex
  if (!adapter) {
    record(timer, { ...base, status: "failed", ...detailOf("timer.detail.no_adapter", { engine: agent.engine }) }, env);
    return { bucket: "failed" };
  }
  // Прошлое срабатывание ещё не доставлено (агент занят долгим ходом, поднимается)
  // — второе не ставим: агент сделал бы одну и ту же работу дважды подряд.
  if (knownEngine(agent.engine)?.timerInbox && readInbox(agent.id, env).some((e) => e.timerId === timer.id)) {
    // В историю — да, в «последний результат» — нет: там ждёт отметка о доставке
    // прошлого события, и затереть её значило бы потерять «доставлено».
    record(timer, { ...base, status: "skipped", ...detailOf("timer.detail.previous_pending") }, env, { keepLast: true });
    return { bucket: "skipped" };
  }
  const where = adapter.status(agent, env, now, sleepers);
  let startRequest = false;
  if (where.state === "offline" || where.state === "sleeping") {
    if (where.state === "offline" && timer.whenOffline !== "start" && !manual) {
      record(timer, { ...base, status: "skipped", ...detailOf("timer.detail.offline") }, env);
      return { bucket: "skipped" };
    }
    // Поднять просят и Claude, и Codex: задание Codex уже лежит в расписании его моста,
    // но выключенный мост его не выполнит, пока его не поднимут.
    startRequest = true;
  }
  const event = {
    id: `${timer.id}-${Date.parse(scheduledFor)}${manual ? `-m${now.getTime()}` : ""}`,
    // Строка происхождения — в самом тексте задания: он подписан, и слушатели прежней версии
    // (формат события тот же) покажут её тоже, просто ниже.
    agent: agent.id, timerId: timer.id, title: timer.title, prompt: withProvenance(timer), scheduledFor, createdAt: now.toISOString(),
  };
  let delivered;
  try { delivered = adapter.deliver(agent, event, env); }
  catch (error) {
    record(timer, { ...base, status: "failed", eventId: event.id, ...detailOf("timer.detail.send_failed", { error: errorPhrase(error) }) }, env);
    return { bucket: "failed" };
  }
  // Адаптер мог вернуть только detail (свой набор адаптеров в тестах) — ключ тогда не пишем.
  let detail = delivered.detailKey
    ? { detail: delivered.detail, detailKey: delivered.detailKey, detailParams: delivered.detailParams }
    : { detail: delivered.detail };
  if (startRequest) {
    requestStart(agent.id, env, now);
    detail = detailOf(where.state === "sleeping" ? "timer.detail.sleeping_wake" : "timer.detail.offline_wake");
  } else if (where.state === "online" && where.listening === false && knownEngine(agent.engine)?.timerInbox) {
    detail = detailOf("timer.detail.no_listener");
  }
  record(timer, { ...base, status: delivered.status, eventId: event.id, ...detail }, env);
  return { bucket: "fired", startRequest };
}

/** «Запустить сейчас» — вне расписания; следующий срок не сдвигается. */
export function fireNow(id, { env = process.env, caller = callerFromEnv(env), now = new Date(), adapterSet = adapters } = {}) {
  return mutate(env, (data) => {
    const timer = findTimer(data, id, caller);
    // Закончившийся таймер не запускается: сначала продлить (новый срок окончания).
    if (timerEnded(timer, now)) throw new TextError("timer.error.ended");
    fire(timer, now.toISOString(), { env, now, adapterSet, manual: true });
    timer.lastFiredAt = now.toISOString();
    return timer;
  });
}

// --- просьбы поднять агента ----------------------------------------------------------------------
//
// Поднимать агентов умеет только консольная панель (она одна надёжно узнаёт живую
// сессию — дубли, старые launcher'ы, сон). Планировщик оставляет ей просьбу файлом.

export function requestStart(agentId, env, now) {
  writeFileAtomic(startRequestFile(agentId, env), JSON.stringify({ agent: agentId, at: now.toISOString() }));
}

export function listStartRequests(env = process.env) {
  const dir = join(timersDir(env), "start-requests");
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((n) => n.endsWith(".json")).map((n) => readJsonOrDefault(join(dir, n), null)).filter((r) => r && isValidId(r.agent));
}

export function clearStartRequest(agentId, env = process.env) {
  if (isValidId(agentId)) rmSync(startRequestFile(agentId, env), { force: true });
}
