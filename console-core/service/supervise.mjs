// Проход присмотра службы (service.mjs): факты о каждом агенте, решения по ним (supervise-plan.mjs) и исполнение.
import { messageOf } from "../i18n.mjs";
import { stoppedAt } from "../operator-stop.mjs";
import { takeStopDeferred } from "../stop-request.mjs";
import { late } from "../wiring.mjs";
import { secretaryLastActivity } from "./fleet.mjs";
import { NOTICE_MS } from "./notice.mjs";
import { planRestarts, planSleep, planStartup, rowState } from "./supervise-plan.mjs";

/** Отпечаток кода агентов читает все файлы, от которых зависят процессы агентов. */
const CODE_CHECK_MS = 60_000;

/** Зависимости — из объекта службы (service.mjs): значения сразу, функции других модулей — при вызове (late). */
export function createSupervise(service) {
  const {
    activity, blocked, busy, codeChanged, exclusive, fleet, isWanted, locks, log, logText, noticeLine, notify, now, pidOf,
    problems, processStart, readDecisions, registry, restarts, run, selfCheckFailed, servicePause, setSleeping, startProcess,
    token, tokenReady, unisolated, waking, wantedKeys, watch, writeDecisions,
  } = service;
  const { putToSleep, wake } = late(service, "служба");

  const wakesSeen = new Map(); // key -> когда будили в последний раз: о каждой попытке говорят один раз
  let booted = false;

  // Когда сменился код агентов (console-core/agent-code.mjs): отпечаток — раз в минуту.
  let codeCheck = { at: -Infinity, value: null };
  const changedAt = () => {
    if (now() - codeCheck.at >= CODE_CHECK_MS) {
      try { codeCheck = { at: now(), value: codeChanged() }; } catch (error) { codeCheck = { at: now(), value: null }; log(`отпечаток кода агентов: ${error.message}`); }
    }
    return codeCheck.value;
  };

  /** Первый проход службы: лежащих — спать или не больше предела (planStartup). */
  function bootstrap(agents) {
    booted = true;
    const paused = servicePause.holds();
    const plan = planStartup(agents, readDecisions(), { running: (agent) => pidOf(agent) > 0, held: (agent) => stoppedAt(agent) !== null || paused(agent.key) });
    if (!plan) return;
    if (plan.notice) notify(plan.notice.key, plan.notice.params);
    log(plan.log);
    writeDecisions(plan.decisions);
  }

  /**
   * Реестр не читается — как у супервизора Windows: агенты — по прежнему списку (readRegistry),
   * причина — в журнал один раз, в строку уведомлений — коротко, без пути. Исправили — строка
   * снята, следующая порча будет записана заново. Возвращает true, пока реестр испорчен.
   */
  function checkRegistry() {
    const broken = registry();
    if (broken) {
      if (problems.report("registry", "ps.log.registry_unreadable", logText("ps.log.registry_unreadable", { error: messageOf(broken, logText) }))) notify("ps.notice.registry_unreadable");
      return true;
    }
    if (problems.has("registry")) {
      problems.clear("registry");
      noticeLine.clear("ps.notice.registry_unreadable");
    }
    return false;
  }

  /**
   * Живой агент: чем занят. Лаунчер общего режима отложил сон (агент был занят) — отметка
   * «спит» снимается, иначе работающий числился бы спящим и больше не засыпал (decisions —
   * снимок этого прохода, правится вместе с диском).
   */
  function observeAlive(agent, row, decisions, said) {
    locks.forget(agent);
    if (decisions.sleeping.has(agent.key) && takeStopDeferred(agent)) {
      setSleeping(agent, false);
      decisions.sleeping.delete(agent.key);
      watch.forget(agent.key);
      log(`${agent.key}: сон отложен лаунчером — агент занят`);
    }
    const { wake: woken, consolePid, ...seen } = activity(agent, row.pid);
    row.consolePid = consolePid ?? null;
    row.wake = woken ?? null;
    Object.assign(row, seen, rowState({ alive: true, activity: seen }));
    // Будильник общего режима работает в лаунчере; служба только сообщает о попытке.
    if (woken?.at && wakesSeen.get(agent.key) !== woken.at) {
      if (wakesSeen.has(agent.key) || now() - Date.parse(woken.at) < NOTICE_MS) said.push({ key: "ps.notice.wake.sent", params: { bot: agent.name, attempt: woken.attempt, max: woken.max } });
      wakesSeen.set(agent.key, woken.at);
    }
    row.startedAt = processStart(row);
  }

  /** Поднимать ли лежащего ради работы на диске (agent-work.mjs). Не прочиталась — нет: в журнал один раз. */
  function hasWakingWork(agent) {
    const work = waking(agent);
    const topic = `work:${agent.key}`;
    if (work === "unknown") problems.report(topic, "ps.log.agent_work_unread", logText("ps.log.agent_work_unread", { bot: agent.name }));
    else problems.clear(topic);
    return work === "work" || work === "due";
  }

  /**
   * Лежащий агент: ступень лестницы (rowState). Факты — геттерами: диск, доступ и проба Telegram
   * спрашиваются, только когда ступень до них дошла. Спящего пора будить — сон снимается здесь,
   * а поднимут его правила перезапуска (planRestarts), с теми же проверками. О сдавшемся Telegram спрашивают
   * так же: новое сообщение поднимает и его, с выдержкой (restart-policy.mjs).
   */
  function observeDown(agent, row, decisions, held, said) {
    const facts = {
      alive: false, get lockHeld() { return locks.check(agent); }, kind: agent.kind, enabled: agent.enabled, unsupported: agent.unsupported,
      get accessBlocked() { return blocked(agent); },
      get isolationBlocked() { return unisolated(agent) || selfCheckFailed(agent); },
      get tokenReady() { return tokenReady(agent); },
      get wanted() { return isWanted(agent, decisions.wanted); },
      busy: busy.has(agent.key), paused: held(agent.key), sleeping: decisions.sleeping.has(agent.key), sleepEnabled: decisions.sleepEnabled,
      get pendingWork() { return hasWakingWork(agent); },
      get probe() { return watch.check(agent.key, () => token(agent)); },
      quitting: run.quitting,
    };
    const { state, wake: reason } = rowState(facts);
    if (reason) {
      wake(agent, reason === "work" ? "есть принятая работа" : "новое сообщение");
      if (reason === "message") said.push({ key: "ps.notice.sleep.waking", params: { bot: agent.name } });
    }
    row.state = state;
    const gaveUp = (restarts.get(agent.key)?.gaveUpAt ?? null) !== null;
    if (state === "down" && gaveUp && decisions.sleepEnabled && agent.kind !== "secretary") row.message = facts.probe === "wake";
  }

  /**
   * Строка агента по фактам. Сбой одного агента других не касается: строка — «неизвестно», и
   * усыплять его на этом проходе не решают (failed).
   */
  function observe(agent, decisions, held, said, failed) {
    const row = { agent, pid: 0, state: "unknown", chats: null, lastActivity: agent.kind === "secretary" ? secretaryLastActivity(agent.stateDir) : null };
    // Без каталога: не запущен и не запустится; причина — в ответе на команду.
    if (agent.problem) return Object.assign(row, rowState({ problem: agent.problem }));
    try {
      row.pid = pidOf(agent);
      if (row.pid) observeAlive(agent, row, decisions, said);
      else observeDown(agent, row, decisions, held, said);
    } catch (error) {
      log(`${agent.key}: ${error.message}`);
      failed.add(row);
    }
    return row;
  }

  /**
   * Один проход: строки снимка, затем решения (перезапуск, сон) и их исполнение — по строкам
   * в порядке флота, уведомления каждой — в порядке событий.
   */
  function supervise() {
    const registryBroken = checkRegistry();
    const agents = fleet();
    // Первый проход — по прочитанному реестру: иначе агенты, которых испорченный реестр
    // спрятал, после исправления поднялись бы мимо правил первого прохода (сон, порция).
    if (!booted && !registryBroken) bootstrap(agents.filter((a) => !a.problem));
    const decisions = readDecisions();
    const held = servicePause.holds();
    const said = new Map(agents.map((agent) => [agent.key, []]));
    const failed = new Set();
    const rows = agents.map((agent) => observe(agent, decisions, held, said.get(agent.key), failed));
    const restartPlans = planRestarts(rows, restarts, { now: now(), quitting: run.quitting });
    const live = rows.filter((row) => row.pid && !failed.has(row));
    const sleepy = new Set(planSleep(live, watch, { decisions, busy: (key) => busy.has(key), quitting: run.quitting, codeChangedAt: live.length ? changedAt() : null }));
    for (const row of rows) {
      const { agent } = row;
      try {
        const plan = restartPlans.get(agent.key);
        for (const { key, params } of [...plan?.first ?? [], ...said.get(agent.key) ?? [], ...plan?.notices ?? []]) notify(key, params);
        if (plan?.state) row.state = plan.state;
        if (plan?.start) {
          if (row.message) watch.forget(agent.key); // ждёт ли ещё — после подъёма спросят заново
          // Пока подъём ждал очереди, владелец мог остановить агента или уже запустить его.
          exclusive(agent, async () => { if (!run.quitting && isWanted(agent, wantedKeys()) && !pidOf(agent)) await startProcess(agent); })
            .catch((error) => log(`${agent.key}: не поднялся: ${error.message}`));
        }
        if (sleepy.has(row)) exclusive(agent, () => putToSleep(agent)).catch((error) => log(`${agent.key}: не заснул: ${error.message}`));
      } catch (error) {
        log(`${agent.key}: ${error.message}`);
      }
    }
    return rows;
  }

  return { supervise, changedAt };
}
