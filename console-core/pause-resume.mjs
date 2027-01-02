// Пауза агентов — шаги с файлом и доставкой (решения — agent-pause.mjs). Одни и те же для
// супервизора Windows (через console-core/pause-cli.mjs) и службы Linux и macOS
// (console-core/service/pause.mjs): включить, отметить остановленных, снять, сама ли кончилась,
// следующая порция подъёма. Сообщение агенту ложится в его очередь таймеров ДО подъёма (как
// письмо коллеги): слушатель Claude берёт его при старте сессии, мост Codex — из своего расписания.

import { autoEnd, beginPause, dismissFromResume, endPause, markAgent, markFailed, markStopped, readPause, resumeMessage, resumeStep, writePause } from "./agent-pause.mjs";
import { agentMarker, readReaped } from "./agent-reap.mjs";
import { knownEngine } from "./engines.mjs";
import { panelTranslator } from "./i18n.mjs";
import { MAIL_TIMER_ID, adapters, resolveAgent } from "./timers.mjs";

/**
 * Включить паузу: value — значение команды (agent-pause.mjs parsePauseValue), rows — строки
 * флота (rememberAgent). Записано до остановки: служба, упавшая посреди, поднимется уже на
 * паузе и никого не разбудит. Возвращает новое состояние.
 */
export function pauseOn(env, rows, choice, { now = new Date(), modelServer = false, onCorrupt } = {}) {
  const state = beginPause(readPause(env, { onCorrupt }), rows, { now, until: choice.until, program: choice.program, modelServer });
  writePause(state, env);
  return state;
}

/** Кто из списка паузы уже остановлен: isUp(key) — работает ли агент. Пишет файл, только если что-то изменилось. */
export function pauseStopped(env, isUp, { onCorrupt } = {}) {
  const current = readPause(env, { onCorrupt });
  const state = markStopped(current, isUp);
  if (state !== current) writePause(state, env);
  return state;
}

/** Снять паузу (владелец, срок, программа). Не на паузе — null. */
export function pauseOff(env, { now = new Date(), by = "owner", onCorrupt } = {}) {
  const state = endPause(readPause(env, { onCorrupt }), { now, by });
  if (state) writePause(state, env);
  return state;
}

/** Кончилась ли пауза сама; да — снимает её и возвращает причину. */
export function pauseAutoEnd(env, { now = new Date(), programRunning = null, onCorrupt } = {}) {
  const current = readPause(env, { onCorrupt });
  const { end, state } = autoEnd(current, { now, programRunning });
  if (end) { pauseOff(env, { now, by: end }); return end; }
  if (state !== current) writePause(state, env);
  return null;
}

/** Куда класть сообщение агенту: { to, adapter }; null — некуда (секретарь, удалён, выключен). */
function mailbox(entry, env, adapterSet) {
  if (entry.kind === "secretary" || !entry.id) return null;
  const to = resolveAgent(entry.id, env);
  const adapter = to?.stateDir ? adapterSet[knownEngine(to.engine)?.harness ?? to.engine] : null;
  return adapter && to.enabled ? { to, adapter } : null;
}
/** Один id на снятие паузы: при повторе (служба перезапустилась посреди снятия) второго письма нет. */
const messageId = (state) => `pause-${Date.parse(state.endedAt)}`;

/** Доставить агенту сообщение «работа стояла на паузе — продолжай». Секретарю — нет (он не ведёт работу ходами). */
export function deliverResumeMessage(entry, state, { env = process.env, now = new Date(), t = panelTranslator(env), adapterSet = adapters } = {}) {
  const box = mailbox(entry, env, adapterSet);
  if (!box) return false;
  const { to, adapter } = box;
  let reaped = null;
  try { reaped = readReaped(agentMarker({ kind: entry.kind, id: entry.id }), env); } catch { /* имя без метки — убранного не узнать */ }
  // Время — у каждой команды своё; у записей прежней версии — одно на всех.
  const lately = (reaped?.killed ?? []).filter((k) => Date.parse(k.at ?? reaped.at) >= Date.parse(state.since)).map((k) => k.command);
  const event = {
    id: messageId(state), agent: to.id, timerId: MAIL_TIMER_ID,
    title: t("pause.resume.title"), prompt: resumeMessage(entry, { since: state.since, endedAt: state.endedAt, reaped: lately }, t),
    scheduledFor: now.toISOString(), createdAt: now.toISOString(),
  };
  adapter.deliver(to, event, env);
  return true;
}

/** Забрать ещё не прочитанное агентом сообщение: остановленному «продолжай» ни к чему и при следующем запуске. */
function withdrawResumeMessage(entry, state, { env = process.env, adapterSet = adapters } = {}) {
  const box = mailbox(entry, env, adapterSet);
  box?.adapter.withdraw(box.to, messageId(state), env);
}

/**
 * Владелец остановил агентов посреди подъёма (keys — ключи флота): их подъём отменён, а сообщение
 * «продолжай» забрано. Возвращает ключи тех, чей подъём отменён; не подъём — пусто.
 */
export function pauseDismiss(env, keys, { now = new Date(), withdraw = withdrawResumeMessage, log = () => {}, onCorrupt } = {}) {
  const { dismissed, state } = dismissFromResume(readPause(env, { onCorrupt }), keys, now);
  if (dismissed.length) writePause(state, env);
  for (const entry of dismissed.filter((a) => a.messaged)) {
    try { withdraw(entry, state, { env }); } catch (error) { log(`${entry.key}: сообщение после паузы не забрано: ${error.message}`); }
  }
  return dismissed.map((entry) => entry.key);
}

/**
 * Следующая порция подъёма: liveOf(key) — живой агент { state, channel } (resumeStep), null — не
 * работает. Тем, кого пора поднимать, сначала — сообщение (один раз на запись), потом их
 * возвращают супервизору. → { start, done, state }.
 */
export function pauseStep(env, { now = new Date(), liveOf, limit, deliver = deliverResumeMessage, log = () => {}, onCorrupt } = {}) {
  const current = readPause(env, { onCorrupt });
  if (current.state !== "resuming") return { start: [], done: current.state === "off", state: current };
  let { start, state } = resumeStep(current, { now, liveOf, limit });
  for (const entry of start) {
    if (entry.messaged || entry.kind === "secretary") continue;
    try { if (deliver(entry, state, { env, now })) state = markAgent(state, entry.key, { messaged: true }); }
    catch (error) { log(`${entry.key}: сообщение после паузы не доставлено: ${error.message}`); }
  }
  writePause(state, env);
  return { start, done: state.state === "off", state };
}

/** Отметить неудачный подъём: запись больше не ждёт. */
export function pauseStartFailed(env, key, { now = new Date(), onCorrupt } = {}) {
  const state = readPause(env, { onCorrupt });
  if (state.state !== "resuming") return;
  writePause(markFailed(state, key, now), env);
}
