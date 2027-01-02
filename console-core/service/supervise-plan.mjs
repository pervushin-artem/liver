// Решения присмотра службы агентов (service.mjs) — без процессов и диска: какое у агента
// состояние (rowState), кого усыпить (planSleep), кого поднять после падения (planRestarts),
// что делать с лежащими после запуска службы (planStartup). Факты о каждом агенте собирает
// и действия исполняет supervise.mjs; здесь — только что из фактов следует. Та же лестница
// для супервизора Windows сверяется золотыми наборами tests/fixtures/supervisor-parity/.

import { OUTDATED_IDLE_MINUTES, isOutdated } from "../agent-code.mjs";
import { MAX_RESTARTS, decideRestart, newRestartState, noteRestartAttempt, recoveredFrom } from "./restart-policy.mjs";
import { IDLE_MS } from "./sleep.mjs";

// Подъёмов за один проход присмотра (проход — раз в секунду). После загрузки машины
// хотят подняться все агенты сразу: двадцать claude и мостов в одну секунду забивают
// память и сеть (супервизор Windows тоже поднимает их порциями).
export const START_BURST = 3;
// Сколько агентов поднимать после запуска службы, если сон выключен (как у Windows).
export const STARTUP_LIMIT = 12;
// Первая встреча с упавшим после запуска службы: падение «давно» — поднять сразу.
const BOOT_DOWN_MS = 24 * 3600_000;

const clock = (ms) => new Date(ms).toTimeString().slice(0, 5);

/**
 * Лестница состояния одного агента. facts — что о нём известно:
 *   problem (каталог не определить), alive (процесс жив), activity (чем занят живой, activityOf),
 *   lockHeld (процесса не нашли, а замок экземпляра держат — lock-watch.mjs),
 *   kind, enabled, unsupported, accessBlocked, isolationBlocked (нет изоляции или самопроверка
 *   моста не прошла), tokenReady, wanted (решено держать запущенным), busy (идёт команда или
 *   подъём), paused (его держит пауза агентов), sleeping, sleepEnabled, pendingWork (его ждёт работа
 *   на диске, ради которой поднимают, — agent-work.mjs), probe (проба Telegram спящего: "wake" | "sleep" | "failed"), quitting (служба выходит).
 * Поля читаются по порядку ступеней и только нужные: служба передаёт их геттерами, чтобы диск
 * и Telegram спрашивались ровно там, где ступень до них дошла.
 * @returns {{state: string, wake?: "work"|"message"}} state "down" — лежит и должен работать:
 *   что с ним, решают правила перезапуска (planRestarts). wake — спящего пора будить.
 */
export function rowState(facts) {
  if (facts.problem) return { state: "closed" }; // не запущен и не запустится; причина — в ответе на команду
  if (facts.alive) return { state: facts.activity.state };
  // Замок экземпляра занят, а процесс не найден: агент работает, запущенный мимо панели. Лежачим он не
  // считается, иначе «остановлены все» было бы неправдой, а правила перезапуска поднимали бы второго.
  if (facts.lockHeld) return { state: facts.busy ? "starting" : "manual" };
  if (!facts.enabled) return { state: "disabled" };
  // Доступ не одобрен или изоляции нет — видно сразу, и у спящего (как у Windows): лаунчер
  // такого не поднимет, а «спит» прятало бы причину до первого сообщения. Самопроверка моста
  // не прошла — подъёмы по кругу ничего не дадут; «запустить» человеком её повторит.
  if (facts.accessBlocked) return { state: "access-blocked" };
  if (facts.isolationBlocked) return { state: "isolation-blocked" };
  // Секретарь в резерве остаётся в резерве и без токена: запускать его никто не собирается.
  if (facts.kind === "secretary" && !facts.wanted) return { state: "reserve" };
  if (!facts.tokenReady) return { state: "need-token" };
  if (!facts.wanted || facts.unsupported) return { state: "closed" };
  if (facts.busy) return { state: "starting" };
  // Пауза агентов: лежащих не будит ни сообщение, ни правила перезапуска.
  if (facts.paused) return { state: facts.sleeping && facts.sleepEnabled ? "sleeping" : "closed" };
  if (facts.sleeping) {
    const work = facts.pendingWork;
    // Сон выключен — спящий лежит «закрытым», как на Windows: Telegram о нём не спрашивают.
    if (!facts.sleepEnabled && !work) return { state: "closed" };
    const checked = work ? "wake" : facts.probe;
    if (checked !== "wake" || facts.quitting) return { state: checked === "failed" ? "sleep-probe-failed" : "sleeping" };
    return { state: "down", wake: work ? "work" : "message" };
  }
  return { state: "down" };
}

/** Сколько простоя до сна: поднятый до смены кода спит после короткого и проснётся уже с новым. */
export const sleepLimitMs = (row, codeChangedAt) => (isOutdated(row.startedAt, codeChangedAt) ? OUTDATED_IDLE_MINUTES * 60_000 : IDLE_MS);

/**
 * Кого из живых усыпить на этом проходе. rows — строки живых агентов, прочитанные без сбоя
 * ({agent, pid, state, lastActivity, startedAt}). memory —
 * присмотр за простоем (createSleepWatch, sleep.mjs): зовётся для каждого живого, чтобы
 * отсчёт простоя шёл и сбрасывался. decisions — {wanted, sleeping, sleepEnabled};
 * busy(key) — у агента идёт команда; codeChangedAt — когда сменился код агентов.
 * @returns строки тех, кого просить заснуть (по порядку).
 */
export function planSleep(rows, memory, { decisions, busy, quitting, codeChangedAt }) {
  const { wanted, sleeping, sleepEnabled } = decisions;
  return rows.filter((row) => {
    const { agent } = row;
    // Уже засыпающий доводит начатое: второй просьбы не нужно.
    const maySleep = sleepEnabled && agent.kind !== "secretary" && wanted.has(agent.key) && !sleeping.has(agent.key) && !busy(agent.key);
    // Простой — с последнего хода (row.lastActivity), не раньше запуска процесса (row.startedAt).
    return memory.idleLongEnough(agent.key, maySleep && row.state === "idle", sleepLimitMs(row, codeChangedAt), row) && !quitting;
  });
}

/**
 * Правила перезапуска на этом проходе. rows — строки присмотра: живые (pid) и лежащие,
 * которых держать запущенными (state "down" из rowState; message — сдавшегося ждёт новое сообщение).
 * memory — Map key → состояние перезапусков (restart-policy.mjs), меняется на месте: это память между
 * проходами. Сдавшийся «падает», пока не проработает положенное; о его редких попытках не уведомляют.
 * Сверх порции START_BURST — на следующем проходе: попытка не тратится.
 * @returns Map key → {state?, start, notices: [{key, params}], first: [{key, params}]}:
 *   state — код для лежащего, start — поднять; notices — после уведомлений самой строки
 *   (поднимаю, падает), first — до них (ожил после падения — раньше того, что агент сделал потом).
 */
export function planRestarts(rows, memory, { now, quitting }) {
  const plans = new Map();
  let launches = 0;
  for (const { agent, pid, state, message } of rows) {
    const plan = { start: false, notices: [], first: [] };
    if (pid) {
      const restart = memory.get(agent.key) ?? newRestartState();
      // Поднят после падения: когда упал и когда ожил — чтобы утром было видно, что было ночью.
      const fell = recoveredFrom(restart, now);
      if (fell !== null && !restart.quietUp) plan.first.push({ key: "registry.service.notice.recovered", params: { name: agent.name, down: clock(fell), up: clock(restart.upSince ?? now) } });
      restart.quietUp = false;
      decideRestart(restart, { alive: true, now });
      plans.set(agent.key, plan);
      continue;
    }
    if (state !== "down") continue;
    let restart = memory.get(agent.key);
    if (!restart) {
      // Первая встреча с тех пор, как поднялась служба (загрузка машины): поднять сразу.
      restart = newRestartState();
      memory.set(agent.key, restart);
      restart.downSince = now - BOOT_DOWN_MS;
      restart.boot = true; // первый подъём после запуска службы — не падение, в уведомления не идёт
    }
    plans.set(agent.key, plan);
    const known = restart.gaveUpAt !== null;
    const raise = decideRestart(restart, { alive: false, now, message }) === "restart" && !quitting;
    const gaveUp = restart.gaveUpAt !== null;
    if (gaveUp && !known) plan.notices.push({ key: "registry.service.notice.gave_up", params: { name: agent.name, count: MAX_RESTARTS } });
    plan.state = gaveUp ? "crash-loop" : raise ? "starting" : "crashed";
    if (!raise || launches >= START_BURST) continue;
    launches++;
    noteRestartAttempt(restart, now);
    plan.start = true;
    restart.quietUp = restart.boot; // подъём после запуска службы — и его «ожил» тоже не новость
    if (restart.boot) restart.boot = false;
    else if (!gaveUp) plan.notices.push({ key: "registry.service.notice.reviving", params: { name: agent.name, attempt: restart.attempts.length, max: MAX_RESTARTS } });
  }
  return plans;
}

/**
 * Первый проход службы (обычно — загрузка машины), как у супервизора Windows: со сном не
 * поднимается никто, кроме секретарей, — лежащие агенты отмечаются спящими и встанут по
 * сообщению или к сроку таймера. Сотня агентов, поднятых разом, съела бы всю память раньше,
 * чем сработает засыпание. Без сна встают и уснувшие, и погашенные вместе со службой: разбудить их
 * некому. Не больше STARTUP_LIMIT, остальных поднимет человек. Работающих (служба перезапустилась,
 * агенты живы) это не касается.
 * agents — флот без «сломанных»; decisions — {wanted, sleeping, sleepEnabled} (не меняются);
 * held(agent) — лежащего держит решение человека или пауза; running(agent) — жив ли процесс:
 * спрашивается последним и только у тех, кого это касается.
 * @returns null — менять нечего; иначе {decisions, notice: {key, params} или null, log}.
 */
export function planStartup(agents, decisions, { running, held }) {
  const asleep = (agent) => decisions.sleeping.has(agent.key);
  const down = agents.filter((a) => a.kind !== "secretary" && a.enabled && !a.unsupported && decisions.wanted.has(a.key) && (!asleep(a) || (!decisions.sleepEnabled && !held(a))) && !running(a));
  if (!down.length) return null;
  const next = { wanted: new Set(decisions.wanted), sleeping: new Set(decisions.sleeping), sleepEnabled: decisions.sleepEnabled };
  if (next.sleepEnabled) {
    for (const agent of down) next.sleeping.add(agent.key);
    return { decisions: next, notice: { key: "ps.startup.sleep_on", params: { count: down.length } }, log: `после запуска службы оставлены спящими: ${down.map((a) => a.key).join(", ")}` };
  }
  const raised = down.slice(0, STARTUP_LIMIT);
  const rest = down.slice(STARTUP_LIMIT);
  for (const agent of raised) next.sleeping.delete(agent.key);
  for (const agent of rest) next.sleeping.add(agent.key);
  if (!rest.length) return raised.some(asleep) ? { decisions: next, notice: null, log: `сон выключен: после запуска службы поднимаются: ${raised.map((a) => a.key).join(", ")}` } : null;
  return { decisions: next, notice: { key: "registry.service.boot_limit", params: { raised: STARTUP_LIMIT, total: down.length } },
    log: `сон выключен: после запуска службы не подняты (предел ${STARTUP_LIMIT}): ${rest.map((a) => a.key).join(", ")}` };
}
