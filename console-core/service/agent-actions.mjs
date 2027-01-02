// Что служба делает с одним агентом или со всеми (service.mjs): запустить, остановить, усыпить, разбудить, сменить модель.
import { agentModelOn } from "../model-server/index.mjs";
import { knownEngine } from "../engines.mjs";
import { TextError, messageOf, panelTranslator } from "../i18n.mjs";
import { setAgentModel } from "../provision.mjs";
import { requestStop } from "../stop-request.mjs";
import { newRestartState } from "./restart-policy.mjs";
import { IDLE_MS } from "./sleep.mjs";

/** Зависимости — из объекта службы (service.mjs). Команды и подъёмы ставит в очередь агента тот, кто зовёт (exclusive). */
export function createAgentActions(service) {
  const {
    activity, background, busy, env, exclusive, holdDown, isWanted, locks, log, notify, now, pending, pidOf, processes, readDecisions,
    restarts, run, setSleeping, setWanted, startProcess, stopLimitMs, stopProcess, tokenReady, unisolated, wantedKeys, watch,
  } = service;

  /** Мягко остановить простаивающего. Пока просьба ждала очереди, всё могло измениться. */
  async function putToSleep(agent) {
    const pid = pidOf(agent);
    const decisions = readDecisions();
    if (run.quitting || !pid || !decisions.sleepEnabled || !decisions.wanted.has(agent.key) || decisions.sleeping.has(agent.key)) return;
    // Идёт работа — это не простой: отсчёт с начала.
    const seen = activity(agent, pid);
    // Общий режим: claude — в консоли tmux, его дерево растёт от consolePid, а не от лаунчера.
    if (seen.state !== "idle" || pending(agent) || background(pid) || (seen.consolePid && background(seen.consolePid))) { watch.resetIdle(agent.key); return; }
    // Отметка — до остановки: иначе служба, упавшая между ними, приняла бы сон за падение.
    setSleeping(agent, true);
    try { requestStop(agent, "drain", now()); } catch (error) { setSleeping(agent, false); throw error; }
    watch.forget(agent.key);
    log(`${agent.key}: засыпает после ${IDLE_MS / 60_000} мин простоя`);
    notify("ps.notice.sleep.asleep", { bot: agent.name, minutes: IDLE_MS / 60_000 });
  }
  /** Снять сон. Поднимет агента обычный присмотр, с теми же проверками. */
  function wake(agent, reason) {
    setSleeping(agent, false);
    restarts.delete(agent.key);
    watch.forget(agent.key);
    log(`${agent.key}: просыпается (${reason})`);
  }

  const answer = (ok, key, params) => ({ ok, message: panelTranslator(env)(key, params) });
  // Каталог агента не определить (негодный проект в реестре): ответ — причиной, путей нет.
  const brokenAnswer = (agent) => (agent?.problem ? answer(false, agent.problem.key, agent.problem.params) : null);
  async function start(agent) {
    const name = agent.key;
    const broken = brokenAnswer(agent);
    if (broken) return broken;
    if (agent.unsupported) return answer(false, "registry.service.shared_mode", { name });
    if (!agent.enabled) return answer(false, "registry.service.disabled", { name });
    if (!tokenReady(agent)) return answer(false, "registry.service.no_token", { name });
    if (unisolated(agent)) return answer(false, "registry.service.isolation_blocked", { name });
    // Команда человека снимает «падает»: счёт подъёмов начинается заново.
    restarts.set(agent.key, newRestartState());
    setWanted(agent, true);
    if (pidOf(agent)) return answer(false, "registry.service.already_running", { name });
    if (locks.check(agent)) return answer(false, "registry.service.locked_elsewhere", { name });
    await startProcess(agent);
    // Модель этой машины или DeepSeek не включена в веб-панели — агент ответит «работать не могу»: сказать сразу.
    if (!agentModelOn(agent.kind, agent.name, env)) return answer(true, knownEngine(agent.kind)?.modelSource === "api" ? "ps.action.starting_deepseek_off" : "ps.action.starting_local_off", { name });
    return answer(true, "registry.service.starting", { name });
  }
  /**
   * «Остановить» — одного или всех, как на Windows: гасится живой агент (или упавший, которого поднимают
   * правила перезапуска). Claude и Codex после остановки спят (сон выключен — «закрыт», пока не запустят), и
   * принятая раньше работа их не поднимает (operator-stop.mjs); секретарь — «в резерве» (reserve.mjs). Лежащему
   * гасить нечего — ответ так и говорит, а удерживать его решено всё равно. byOwner: false — останавливает пауза или
   * выход службы с агентами: это не решение о каждом из них, принятая работа поднимет.
   */
  async function stop(agent, { byOwner = true } = {}) {
    const name = agent.key;
    const decisions = readDecisions();
    if (!pidOf(agent) && locks.check(agent)) {
      setWanted(agent, false); // закроют его там, где запустили, — служба не поднимет снова
      return answer(false, "registry.service.locked_elsewhere", { name });
    }
    if (!pidOf(agent) && (!isWanted(agent, decisions.wanted) || decisions.sleeping.has(name))) {
      if (byOwner && agent.kind !== "secretary" && decisions.sleeping.has(name)) holdDown([agent], true);
      return answer(false, "ps.action.not_running", { name });
    }
    // Сначала решение: служба, упавшая посреди остановки, не поднимет агента снова.
    if (agent.kind === "secretary") setWanted(agent, false);
    else holdDown([agent], byOwner);
    restarts.delete(name);
    await stopProcess(agent);
    return answer(true, "registry.service.stopped", { name });
  }
  /** Модель — в реестре. Работающий перезапускается: запущенные сессии идут на прежней. */
  async function changeModel(agent, model) {
    if (!knownEngine(agent.kind)?.liveModelSwitch) return answer(false, "registry.service.model_claude_only");
    if (agent.model === model) return answer(true, "registry.service.model_same", { model });
    setAgentModel(agent.name, model, { env });
    // Остановленного и спящего смена модели не запускает.
    if (!pidOf(agent) || !wantedKeys().has(agent.key)) return answer(true, "registry.service.model_set", { name: agent.key, model });
    await stopProcess(agent);
    const started = await start(agent);
    return started.ok ? answer(true, "registry.service.model_restarted", { name: agent.key, model }) : started;
  }

  // Гасятся живые и те, чей подъём уже в очереди (он доведётся, затем остановка). Лежащих, которых
  // служба могла бы поднять сама (спят с принятой работой, упали), решение человека удерживает так же:
  // при включённом сне все проснутся на новое сообщение.
  //
  // Все разом и с пределом на каждого (stopLimitMs): ответ на команду приходит всегда — кто
  // остановлен, кто нет и почему. Без предела агент, чья очередь занята (подъём посреди
  // команды), держал бы ответ сколько угодно, и переезд ждал бы его впустую.
  // lifted — чей подъём после паузы отменён этой же командой: он мог упасть, едва встав, и правила
  // перезапуска подняли бы его снова. byOwner: false — пауза (она всех поднимет сама) или выход службы.
  async function stopAll(agents, lifted = [], { byOwner = true } = {}) {
    const alive = agents.filter((agent) => {
      if (busy.has(agent.key) || lifted.includes(agent.key)) return true;
      try { return pidOf(agent) > 0; } catch { return true; } // не опознан — пусть stop скажет почему
    });
    const tr = panelTranslator(env);
    // Чей замок держит неизвестный процесс — тот работает, и флот не остановлен. Спрашивается сразу, без выдержки.
    const down = processes.agentLocked ? agents.filter((agent) => !alive.includes(agent)) : [];
    if (byOwner) {
      try {
        const { wanted } = readDecisions();
        const lying = agents.filter((agent) => !alive.includes(agent) && agent.kind !== "secretary" && wanted.has(agent.key));
        for (const { key } of lying) restarts.delete(key);
        holdDown(lying, true);
      } catch (error) { log(`лежащие не удержаны: ${error.message}`); } // живых это не касается: их остановка — ниже
    }
    const locked = Promise.all(down.map((agent) => locks.ask(agent).catch(() => false)));
    const results = await Promise.allSettled(alive.map((agent) => {
      let timer;
      const limit = new Promise((_, reject) => { timer = setTimeout(() => reject(new TextError("registry.service.stop_timeout", { seconds: Math.max(1, Math.round(stopLimitMs / 1000)) })), stopLimitMs); });
      return Promise.race([exclusive(agent, () => stop(agent, { byOwner })), limit]).finally(() => clearTimeout(timer));
    }));
    const stopped = alive.filter((_, i) => results[i].status === "fulfilled").map((agent) => agent.key);
    const failed = alive.map((agent, i) => (results[i].status === "rejected" ? `${agent.key} (${messageOf(results[i].reason, tr)})` : null)).filter(Boolean);
    const held = down.length ? await locked : [];
    return { stopped, failed: [...failed, ...down.filter((_, i) => held[i]).map((agent) => tr("registry.service.locked_elsewhere", { name: agent.key }))] };
  }

  /**
   * Подъём после паузы — как «Запустить», но уже работающий — удача: пока просьба ждала очереди,
   * его могли поднять человек или прежний проход. Жив ли он, решает процесс, а не строка прохода.
   */
  async function raiseForPause(agent) {
    const result = await start(agent);
    return !result.ok && pidOf(agent) ? answer(true, "registry.service.starting", { name: agent.key }) : result;
  }

  return { putToSleep, wake, answer, brokenAnswer, start, stop, stopAll, changeModel, raiseForPause };
}
