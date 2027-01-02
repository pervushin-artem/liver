// Управление самой панелью из Telegram: команда /liver в меню бота у владельца (docs/ЧАТЫ.md, «Управление
// панелью: /liver»). Кто может и разбор входящего — console-core/telegram-commands.mjs, кнопки и их срок —
// telegram-command-base.mjs, что можно сделать и что панель говорит о себе — liver-actions.mjs.
//
// Два шага на одном сообщении: меню (состояние и кнопки действий), потом вопрос о выбранном. У каждого шага
// свой одноразовый ключ, а на кнопке подтверждения — само действие: исполняется только то, что на ней
// написано. Тот же вопрос, сразу вторым шагом, присылает просьба агента (liver-ask.mjs).
//
// Исполняет служба, не этот процесс. Итог перезапуска, обновления и смены окна пишет владельцу сам
// исполнитель (web-panel/liver-job.mjs): этот процесс к тому времени могли сменить. Здесь — только если тот
// пропал или не начал. Модуль грузится при первой /liver, а не при запуске приёмника.
import { enqueueCommand, readCommandResult } from "./agent-status.mjs";
import { readJsonOrDefault, writeFileAtomic } from "./fsutil.mjs";
import { messageOf } from "./i18n.mjs";
import { LIVER_ACTIONS, liverAction, liverFacts, liverStatusText, mayRun } from "./liver-actions.mjs";
import { liverJobValue, readLiverJob } from "./liver-jobs.mjs";
import { pidAlive } from "./platform/processes.mjs";
import { callbackData, newToken } from "./telegram-command-base.mjs";

/** Сколько ждать проверки новой версии: служба берёт просьбу за секунды, остальное — сеть. */
const CHECK_MS = 60_000;
/** Дольше дело панели не идёт: загрузка новой версии — минуты, перезапуск — до нескольких минут. */
const JOB_MS = 60 * 60_000;
const STEP_MS = 1000;
const SEEN_KEPT = 20;

/** Кнопки вопроса: само действие и отмена. */
export const confirmKeyboard = (action, token, t) => ({ inline_keyboard: [[
  { text: t(`liver.action.${action.id}.button`), callback_data: callbackData("liver", action.id, token) },
  { text: t("liver.telegram.cancel"), callback_data: callbackData("liver", "no", token) },
]] });

/** Отданное действие ещё идёт: второго не начинать. */
export const liverBusy = (record, now) => record?.state === "queued" && now - Number(record.queuedAt) < JOB_MS;

/** ctx — от telegram-commands.mjs: store (запрос с кнопками), call (Bot API), say, t, target («движок:id») и прочее. */
export function createLiverCommand({ env, target, t, say, call, log, now, store, confirmMs, edit, quiet, resultMs, stepMs = STEP_MS, seenFile = store.fileNear("seen") }) {
  const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms).unref?.(); });
  const minutes = Math.round(confirmMs / 60_000);
  const asked = (chatId, messageId, extra) => ({ version: 1, token: newToken(), chatId: String(chatId), messageId: Number(messageId), state: "asked", askedAt: now(), expiresAt: now() + confirmMs, ...extra });
  const keep = (record) => { store.write(record); store.arm(record); };
  const factsOf = (record) => ({ ...liverFacts(env), ...record.checked });

  const menuText = (facts) => say(`${liverStatusText(facts, t)}${facts.running ? `\n\n${t("liver.telegram.hint", { minutes })}` : ""}`);
  const offered = (facts) => LIVER_ACTIONS.filter((action) => action.available(facts));
  const menuKeyboard = (facts, token) => ({ inline_keyboard: [
    ...offered(facts).map((action) => [{ text: t(`liver.action.${action.id}.button`), callback_data: callbackData("liver", action.id, token) }]),
    [{ text: t("liver.telegram.close"), callback_data: callbackData("liver", "no", token) }],
  ] });

  // На паузе агентов команду принимает планировщик (liver-paused.mjs), не подтверждая её Telegram: потом ту же
  // команду получит и сам агент. Второй раз на одно сообщение не отвечаем.
  function firstTime(messageId) {
    const seen = readJsonOrDefault(seenFile, null)?.messages ?? [];
    if (seen.includes(messageId)) return false;
    writeFileAtomic(seenFile, JSON.stringify({ messages: [...seen, messageId].slice(-SEEN_KEPT) }));
    return true;
  }

  async function closePrevious(previous) {
    const old = previous && store.take(previous.token);
    if (old?.state === "asked") await edit(old, say(t("liver.telegram.expired"))).catch(quiet("прежние кнопки не сняты"));
  }

  /** Отдать службе; номер команды. */
  function send(action, jobId) {
    return enqueueCommand(env, action.job ? { action: "liver", value: liverJobValue(action.id, jobId, target) } : action.command);
  }

  /** /liver: состояние и кнопки; новая версия и новое окно — как только служба проверит. */
  async function start(message, reply) {
    if (!firstTime(Number(message.message_id))) { log("эта /liver уже отвечена"); return; }
    const facts = liverFacts(env);
    const previous = store.read();
    if (liverBusy(previous, now())) { await reply(say(`${liverStatusText(facts, t)}\n\n${t("liver.telegram.busy")}`)); return; }
    await closePrevious(previous);
    if (!facts.running) { await reply(menuText(facts)); return; }
    const record = asked(message.chat.id, 0, { step: "menu" });
    const sent = await reply(menuText(facts), { reply_markup: menuKeyboard(facts, record.token) });
    record.messageId = Number(sent?.message_id);
    if (!Number.isSafeInteger(record.messageId)) { log("Telegram не вернул номер сообщения с кнопками — запроса нет"); return; }
    keep(record);
    void check(record).catch(quiet("проверка новой версии"));
  }

  let redraw = Promise.resolve(); // правка меню после проверки: вопрос не должен оказаться под ней
  async function check(record) {
    const jobId = newToken();
    const commandId = send({ id: "check", job: true }, jobId);
    let found = null;
    for (const until = now() + CHECK_MS; !found && now() < until;) {
      await sleep(stepMs);
      const refused = readCommandResult(env, commandId);
      if (refused && !refused.ok) break;
      const job = readLiverJob(env, jobId);
      if (job?.state === "done") found = job.data ?? {};
    }
    const current = store.read();
    if (current?.token !== record.token || current.step !== "menu") return; // уже выбрали, закрыли или вышел срок
    const fresh = { ...current, checked: { ...found, checked: true } };
    store.write(fresh);
    const facts = factsOf(fresh);
    redraw = call("editMessageText", { chat_id: fresh.chatId, message_id: fresh.messageId, text: menuText(facts), reply_markup: menuKeyboard(facts, fresh.token) }).catch(quiet("меню не обновлено"));
    await redraw;
  }

  /** Нажатие действующей кнопки (владелец, чат, сообщение, ключ и срок уже проверены). */
  async function press(choice, record, answer) {
    const action = liverAction(choice);
    const known = record.step === "menu" ? action && action.available(factsOf(record)) : action && choice === record.action;
    if (!known && choice !== "no") { store.arm(record); await answer(t("telegram.command.stale")); return; }
    // Забирается до первого ожидания: второе нажатие уже ничего не найдёт.
    const taken = store.take(record.token);
    if (!taken) { await answer(t("telegram.command.stale")); return; }
    await answer();
    await redraw;
    if (choice === "no") await edit(taken, say(t(taken.step === "menu" ? "liver.telegram.closed" : "liver.telegram.cancelled"))).catch(quiet("отмена не показана"));
    else if (taken.step === "menu") await ask(action, taken);
    else await run(action, taken);
  }

  async function ask(action, menu) {
    const record = asked(menu.chatId, menu.messageId, { step: "confirm", action: action.id });
    keep(record);
    await call("editMessageText", {
      chat_id: record.chatId, message_id: record.messageId, reply_markup: confirmKeyboard(action, record.token, t),
      text: say(`${t(`liver.action.${action.id}.ask`)}\n\n${t("liver.telegram.hint", { minutes })}`),
    });
  }

  async function run(action, taken) {
    const refuse = (reason) => edit(taken, say(t("liver.telegram.failed", { reason }))).catch(quiet("отказ не показан"));
    const facts = liverFacts(env);
    if (!facts.running) { await refuse(t("liver.status.service.down")); return; }
    if (!mayRun(action, facts)) { await refuse(t("liver.telegram.nothing")); return; }
    await edit(taken, say(t(`liver.action.${action.id}.doing`))).catch(quiet("начало не показано")); // до команды: потом процесс могут снять
    const queued = { ...taken, action: action.id, state: "queued", queuedAt: now(), ...(action.job ? { jobId: newToken() } : {}) };
    try { queued.commandId = send(action, queued.jobId); } catch (error) {
      log(`команда не отдана: ${error?.message ?? error}`);
      await refuse(error?.key ? messageOf(error, t) : t("restart.telegram.not_queued"));
      return;
    }
    log(`владелец подтвердил «${action.id}», команда ${queued.commandId} отдана службе`);
    // Пауза снимает и этого агента: о ней владельцу скажет сама пауза (pause-notice.mjs), здесь — только отказ.
    if (!action.stopsAsker) store.write(queued);
    void watch(queued, action).catch(quiet("итог"));
  }

  /** Итог, если его ещё никто не сказал: { ok, text }; { silent } — сказал исполнитель; null — ещё идёт. */
  function outcome(record, action) {
    const result = readCommandResult(env, record.commandId);
    if (result && !result.ok) return { ok: false, text: String(result.message ?? "") };
    const late = now() - Number(record.queuedAt) >= resultMs;
    if (!action.job) return result ? { ok: true, text: String(result.message ?? "") } : late ? { ok: false, text: t("restart.telegram.no_answer") } : null;
    const job = readLiverJob(env, record.jobId);
    if (!job) return late ? { ok: false, text: t(result ? "liver.job.not_started" : "restart.telegram.no_answer") } : null;
    if (job.reported) return { silent: true };
    if (pidAlive(job.pid) && now() - Number(record.queuedAt) < JOB_MS) return null;
    return job.state === "done" ? { ok: true, text: job.text } : { ok: false, text: t("liver.job.lost") };
  }

  async function watch(record, action) {
    let found = null;
    while (!(found = outcome(record, action))) await sleep(stepMs);
    if (action.stopsAsker ? found.ok : !store.take(record.token)) return;
    if (found.silent) return;
    await call("sendMessage", {
      chat_id: record.chatId, text: say(found.ok ? found.text : t("liver.telegram.failed", { reason: found.text })),
      reply_parameters: { message_id: record.messageId, allow_sending_without_reply: true },
    }).catch(quiet("итог не отправлен"));
  }

  /** Новый процесс: дождаться итога отданного прежним. */
  async function resume(record) {
    const action = liverAction(record.action);
    if (action && liverBusy(record, now())) await watch(record, action);
    else store.take(record.token);
  }

  return { start, press, resume };
}
