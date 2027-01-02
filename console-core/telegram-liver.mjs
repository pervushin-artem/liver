// Управление самой панелью из Telegram: команда /liver в меню бота у владельца (docs/ЧАТЫ.md, «Управление
// панелью: /liver»). Кто может и разбор входящего — console-core/telegram-commands.mjs, кнопки и их срок —
// telegram-command-base.mjs, что можно сделать и что панель говорит о себе — liver-actions.mjs.
//
// Два шага на одном сообщении: меню (состояние и кнопки действий) или просьба агента (liver-ask.mjs), потом
// вопрос о выбранном. У каждого шага свой одноразовый ключ, а на кнопке подтверждения — само действие.
//
// Исполняет только кнопка под вопросом, который задал этот самый процесс (confirming): запрос на диске и текст
// первого сообщения мог подделать агент с оболочкой и токеном своего бота («посмотреть фото»), поэтому по
// ним бот лишь спрашивает сам, своими словами. Процесс сменился посреди вопроса — спросит ещё раз.
//
// Исполняет служба, не этот процесс. Итог перезапуска, обновления и смены окна пишет владельцу сам
// исполнитель (web-panel/liver-job.mjs): этот процесс к тому времени могли сменить. Здесь — только если тот
// пропал или не начал. Модуль грузится при первой /liver, а не при запуске приёмника.
import { enqueueCommand, readCommandResult } from "./agent-status.mjs";
import { chatReason } from "./chat-reason.mjs";
import { readJsonOrDefault, writeFileAtomic } from "./fsutil.mjs";
import { messageOf } from "./i18n.mjs";
import { LIVER_ACTIONS, askText, liverAction, liverFacts, liverStatusText, mayRun, whyNot } from "./liver-actions.mjs";
import { liverJobValue, readLiverJob } from "./liver-jobs.mjs";
import { pidAlive } from "./platform/processes.mjs";
import { callbackData, newToken } from "./telegram-command-base.mjs";
import { RESTART_RESULT_MS } from "./telegram-restart.mjs";

/** Сколько ждать проверки новой версии: служба берёт просьбу за секунды, остальное — сеть. */
const CHECK_MS = 60_000;
/** Дольше дело панели не идёт: загрузка новой версии — минуты, перезапуск — до нескольких минут. */
const JOB_MS = 60 * 60_000;
/** Итог старше этого владельцу уже ни к чему. */
const STALE_MS = 2 * JOB_MS;
/** Между отметкой «начинаю» и командой службе — одна правка сообщения. */
const START_MS = 2 * 60_000;
const STEP_MS = 1000;
const SEEN_KEPT = 20;

/** Кнопки вопроса: само действие и отмена. */
export const confirmKeyboard = (action, token, t) => ({ inline_keyboard: [[
  { text: t(`liver.action.${action.id}.button`), callback_data: callbackData("liver", action.id, token) },
  { text: t("liver.telegram.cancel"), callback_data: callbackData("liver", "no", token) },
]] });

/**
 * Чем кончилось начатое действие: { ok, text }; { silent } — сказал исполнитель; null — ещё идёт. Судит по ответу
 * службы и файлу дела, а не по самому запросу: тот мог остаться от снятого процесса.
 */
function outcomeOf(env, record, { now, t, resultMs }) {
  const age = Number.isFinite(record.queuedAt) ? now - record.queuedAt : Infinity;
  if (record.state === "starting") return age < START_MS ? null : { ok: false, text: t("liver.telegram.not_begun") };
  const result = readCommandResult(env, record.commandId);
  if (result && !result.ok) return { ok: false, text: chatReason(result.message) || t("liver.job.internal") };
  const late = age >= resultMs;
  if (!record.jobId) return result ? { ok: true, text: chatReason(result.message) || t("liver.telegram.done") } : late ? { ok: false, text: t("restart.telegram.no_answer") } : null;
  const job = readLiverJob(env, record.jobId);
  if (!job) return late ? { ok: false, text: t(result ? "liver.job.not_started" : "restart.telegram.no_answer") } : null;
  if (job.reported) return { silent: true };
  if (pidAlive(job.pid) && age < JOB_MS) return null;
  return job.state === "done" ? { ok: true, text: job.text } : { ok: false, text: t("liver.job.lost") };
}

/** Начатое действие ещё идёт: второго не начинать. */
export const liverBusy = (env, record, now, resultMs = RESTART_RESULT_MS) => ["starting", "queued"].includes(record?.state)
  && outcomeOf(env, record, { now, t: String, resultMs }) === null;

/** ctx — от telegram-commands.mjs: store (запрос с кнопками), call (Bot API), say, t, target («движок:id») и прочее. */
export function createLiverCommand({ env, target, t, say, call, log, now, store, confirmMs, edit, quiet, resultMs, stepMs = STEP_MS, seenFile = store.fileNear("seen") }) {
  const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms).unref?.(); });
  const minutes = Math.round(confirmMs / 60_000);
  const asked = (chatId, messageId, extra) => ({ version: 1, token: newToken(), chatId: String(chatId), messageId: Number(messageId), state: "asked", askedAt: now(), expiresAt: now() + confirmMs, ...extra });
  const keep = (record) => { store.write(record); store.arm(record); };
  // Помнит только этот процесс, а не файл запроса: последний заданный вопрос и проверенное службой для меню.
  let confirming = null; // { token, action, checked }
  let verified = null; // { token, checked }
  const factsOf = (record) => ({ ...liverFacts(env), ...(verified?.token === record.token ? verified.checked : {}) });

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
    if (!old) return;
    if (old.state !== "asked") await tell(old, outcome(old));
    else if (old.messageId) await edit(old, say(t("liver.telegram.expired"))).catch(quiet("прежние кнопки не сняты")); // без номера — просьба ещё отправляется
  }

  /** Отдать службе; номер команды. */
  function send(action, jobId, commit = "") {
    return enqueueCommand(env, action.job ? { action: "liver", value: liverJobValue(action.id, jobId, target, commit) } : action.command);
  }

  /** /liver: состояние и кнопки; новая версия и новое окно — как только служба проверит. */
  async function start(message, reply) {
    if (!firstTime(Number(message.message_id))) { log("эта /liver уже отвечена"); return; }
    const facts = liverFacts(env);
    const previous = store.read();
    if (liverBusy(env, previous, now(), resultMs)) { await reply(say(`${liverStatusText(facts, t)}\n\n${t("liver.telegram.busy")}`)); return; }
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
  /** Спросить службу о новой версии и новом окне; не ответила — { checked } без ответа. */
  async function probe() {
    const jobId = newToken();
    const commandId = send({ id: "check", job: true }, jobId);
    for (const until = now() + CHECK_MS; now() < until;) {
      await sleep(stepMs);
      const refused = readCommandResult(env, commandId);
      if (refused && !refused.ok) break;
      const job = readLiverJob(env, jobId);
      if (job?.state === "done") return { ...job.data, checked: true };
    }
    return { checked: true };
  }

  async function check(record) {
    const checked = await probe();
    const current = store.read();
    if (current?.token !== record.token || current.step !== "menu") return; // уже выбрали, закрыли или вышел срок
    verified = { token: current.token, checked };
    const facts = factsOf(current);
    redraw = call("editMessageText", { chat_id: current.chatId, message_id: current.messageId, text: menuText(facts), reply_markup: menuKeyboard(facts, current.token) }).catch(quiet("меню не обновлено"));
    await redraw;
  }

  /** Нажатие действующей кнопки (владелец, чат, сообщение, ключ и срок уже проверены). */
  async function press(choice, record, answer) {
    const action = liverAction(choice);
    const known = record.step === "menu" ? action && mayRun(action, factsOf(record)) : action && choice === record.action;
    if (!known && choice !== "no") { store.arm(record); await answer(t("telegram.command.stale")); return; }
    // Забирается до первого ожидания: второе нажатие уже ничего не найдёт.
    const facts = factsOf(record);
    const taken = store.take(record.token);
    if (!taken) { await answer(t("telegram.command.stale")); return; }
    await answer();
    await redraw;
    if (choice === "no") await edit(taken, say(t(taken.step === "menu" ? "liver.telegram.closed" : "liver.telegram.cancelled"))).catch(quiet("отмена не показана"));
    else if (confirming?.token === taken.token && confirming.action === choice) await run(action, taken, confirming.checked);
    else if (action.checked && !facts.checked) void probeAndAsk(action, taken).catch(quiet("вопрос после проверки")); // приём сообщений её не ждёт
    else await ask(action, taken, facts);
  }

  /** О чём меню ещё не знает (просьба агента, новый процесс): сначала проверка, чтобы в вопросе был номер версии. */
  async function probeAndAsk(action, before) {
    await edit(before, say(t("liver.telegram.checking"))).catch(quiet("проверка не показана"));
    const facts = { ...liverFacts(env), ...await probe() };
    if (store.read()) await edit(before, say(t("liver.telegram.expired"))); // тем временем открыли другое
    else await ask(action, before, facts);
  }

  async function ask(action, before, facts) {
    if (!mayRun(action, facts)) { await edit(before, say(t("liver.telegram.failed", { reason: whyNot(action, facts, t) }))); return; }
    const record = asked(before.chatId, before.messageId, { step: "confirm", action: action.id });
    confirming = { token: record.token, action: action.id, checked: { update: facts.update, window: facts.window, checked: facts.checked } };
    keep(record);
    await call("editMessageText", {
      chat_id: record.chatId, message_id: record.messageId, reply_markup: confirmKeyboard(action, record.token, t),
      text: say(`${askText(action, facts, t)}\n\n${t("liver.telegram.hint", { minutes })}`),
    }).catch((error) => { // вопроса не видно — подтверждать нечего, под чужими словами он не останется
      confirming = null;
      store.take(record.token);
      throw error;
    });
  }

  async function run(action, taken, checked) {
    const refuse = (reason) => edit(taken, say(t("liver.telegram.failed", { reason }))).catch(quiet("отказ не показан"));
    const facts = { ...liverFacts(env), ...checked };
    if (!facts.running) { await refuse(t("liver.status.service.down")); return; }
    if (!mayRun(action, facts)) { await refuse(whyNot(action, facts, t)); return; }
    // Отметка — до правки сообщения: снимут процесс между ней и командой — новый скажет, что не начато.
    const starting = { ...taken, action: action.id, state: "starting", queuedAt: now(), ...(action.job ? { jobId: newToken() } : {}) };
    store.write(starting);
    await edit(taken, say(t(`liver.action.${action.id}.doing`))).catch(quiet("начало не показано")); // до команды: потом процесс могут снять
    if (!store.take(starting.token)) { log("правка сообщения шла слишком долго: действие уже названо неначатым"); return; }
    const queued = { ...starting, state: "queued", queuedAt: now() };
    try { queued.commandId = send(action, queued.jobId, action.id === "update" ? facts.update.target : ""); } catch (error) {
      log(`команда не отдана: ${error?.message ?? error}`);
      await refuse(error?.key ? messageOf(error, t) : t("restart.telegram.not_queued"));
      return;
    }
    log(`владелец подтвердил «${action.id}», команда ${queued.commandId} отдана службе`);
    // Пауза снимает и этого агента: о ней владельцу скажет сама пауза (pause-notice.mjs), здесь — только отказ.
    if (!action.stopsAsker) store.write(queued);
    void watch(queued, action).catch(quiet("итог"));
  }

  const outcome = (record) => outcomeOf(env, record, { now: now(), t, resultMs });

  async function watch(record, action) {
    let found = null;
    while (!(found = outcome(record))) await sleep(stepMs);
    if (action.stopsAsker ? found.ok : !store.take(record.token)) return;
    await tell(record, found);
  }

  /** Сказать итог, если его не сказал исполнитель и он ещё к месту. */
  async function tell(record, found) {
    if (!found || found.silent || !(now() - record.queuedAt < STALE_MS)) return;
    await call("sendMessage", {
      chat_id: record.chatId, text: say(found.ok ? found.text : t("liver.telegram.failed", { reason: found.text })),
      reply_parameters: { message_id: record.messageId, allow_sending_without_reply: true },
    }).catch(quiet("итог не отправлен"));
  }

  /** Новый процесс: дождаться итога отданного прежним. */
  async function resume(record) {
    const action = liverAction(record.action);
    if (action && record.state === "queued") await watch(record, action);
    else if (store.take(record.token) && record.state === "starting") await tell(record, { ok: false, text: t("liver.telegram.not_begun") });
  }

  return { start, press, resume };
}
