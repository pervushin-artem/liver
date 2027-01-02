// Работа к сроку (service.mjs): просьбы планировщика таймеров, долговечное расписание, события таймеров в консоль.
import { createDurableSchedule } from "../durable-schedule.mjs";
import { messageOf, panelTranslator } from "../i18n.mjs";
import { sessionName } from "../platform/consoles.mjs";
import { late } from "../wiring.mjs";
import { MODELS_ENSURE_MS } from "./real.mjs";
import { createTimerInput } from "./timer-input.mjs";

/** Зависимости — из объекта службы (service.mjs): значения сразу, функции других модулей — при вызове (late). */
export function createDueWork(service) {
  const {
    blocked, env, exclusive, fleet, isWanted, log, logText, models, notify, now, pidOf, problems, processStart,
    readDecisions, run, scheduleTimeZone, servicePause, timers, transcriptOf, typeInto,
  } = service;
  const { answer, brokenAnswer, changedAt, start } = late(service, "служба");

  const raising = new Set(); // агенты, чью просьбу уже исполняем
  let modelsEnsuredAt = -Infinity;

  /**
   * Поднять агента к сроку (таймер, расписание). Решение проверяется в очереди агента: пока
   * просьба ждала, владелец мог его запустить или остановить, а правила перезапуска — поднять.
   * Упавшего поднимают правила перезапуска, а не срок, ждущего порции после паузы — пауза. Спящего и закрытого — как кнопкой
   * «Запустить» (так и на Windows): отказ возвращается с причиной. started: false — этот вызов никого не
   * запускал: агент уже работает или его поднимет кто-то другой, в ответе — кто. null — служба выходит.
   */
  function raiseForWork(agent) {
    return exclusive(agent, async () => {
      if (run.quitting) return null;
      const broken = brokenAnswer(agent);
      if (broken) return broken;
      const decisions = readDecisions();
      const others = (key) => ({ ...answer(true, key, { name: agent.key }), started: false });
      if (pidOf(agent)) return others("registry.service.already_running");
      if (servicePause.holds()(agent.key)) return others("registry.service.raise_after_pause");
      if (isWanted(agent, decisions.wanted) && !decisions.sleeping.has(agent.key)) return others("registry.service.raise_by_rules");
      if (blocked(agent)) return answer(false, "registry.service.access_blocked", { name: agent.key });
      return start(agent);
    });
  }

  /** Просьба планировщика поднять агента. Снимается в конце: упавшая служба её повторит. */
  async function raiseForTimer(id) {
    const agent = fleet().find((a) => a.key === `claude:${id}` || a.key === `codex:${id}`);
    const broken = brokenAnswer(agent);
    if (broken) {
      timers.fail(id, broken.message, env);
      log(`${agent.key}: таймер не поднял: ${broken.message}`);
    } else if (agent && timers.waiting(id, env, agent) && !pidOf(agent)) {
      const result = await raiseForWork(agent);
      if (!result) return; // служба останавливается — просьба остаётся следующей
      if (!result.ok) {
        timers.fail(id, result.message, env);
        log(`${agent.key}: таймер не поднял: ${result.message}`);
        notify("ps.notice.timers.start_failed", { bot: agent.name, reason: result.message });
      } else if (result.started === false) log(`${agent.key}: подошёл срок таймера: ${result.message}`);
      else notify("ps.notice.timers.starting", { bot: agent.name });
    }
    timers.clear(id, env);
  }

  function syncTimers() {
    // Служба выходит («Остановить → Всё» гасит и планировщик): не поднимать его снова.
    if (run.quitting) return;
    // По отметке о коде ensureDaemon узнаёт демона прежней версии: она нужна и когда живых агентов нет.
    changedAt();
    // Сбой планировщика и одной просьбы присмотра за агентами не касается.
    try { timers.ensureDaemon(env); } catch (error) { log(`планировщик таймеров: ${error.message}`); }
    // Пауза агентов: сервер моделей погашен, просьбы таймеров ждут — подниматься нечему.
    if (servicePause.paused()) return;
    if (now() - modelsEnsuredAt >= MODELS_ENSURE_MS) {
      modelsEnsuredAt = now();
      try { models.ensure(env); } catch (error) { log(`сервер моделей: ${error.message}`); }
    }
    let requests = [];
    try { requests = timers.requests(env); } catch (error) { log(`просьбы таймеров: ${error.message}`); }
    for (const { agent: id } of requests) {
      if (run.quitting || raising.has(id)) continue;
      raising.add(id);
      raiseForTimer(id)
        .catch((error) => {
          log(`таймер, агент ${id}: ${error.message}`);
          // Запуск не удался — сбой виден в таймере, и просьба не повторяется каждые 5 секунд.
          timers.fail(id, messageOf(error, panelTranslator(env)), env);
          timers.clear(id, env);
        })
        .catch((error) => log(`таймер, агент ${id}: ${error.message}`))
        .finally(() => raising.delete(id));
    }
  }

  // Событие таймера, которое не забрал слушатель сессии, — вводом в консоль (timer-input.mjs).
  const { injectStale } = createTimerInput({ env, timers, problems, logText, now, notify, log, typeInto, processStart });

  // Долговечное расписание: задания, которые агент поставил себе сам.
  const schedule = createDurableSchedule({ now, log, notify, transcriptOf, processStart, timeZone: scheduleTimeZone });
  function runSchedule(rows) {
    if (run.quitting) return;
    try { schedule.sweep(rows); } catch (error) { log(`расписание: сбой обхода: ${error.message}`); }
    try {
      schedule.deliver(rows, {
        start: (agent) => raiseForWork(agent).then((result) => result ?? answer(false, "registry.service.quit")),
        type: (agent, prompt) => typeInto(sessionName(agent.name), prompt),
      }).catch((error) => log(`расписание: сбой доставки: ${error.message}`));
    } catch (error) { log(`расписание: сбой доставки: ${error.message}`); }
  }

  return { syncTimers, injectStale, schedule, runSchedule };
}
