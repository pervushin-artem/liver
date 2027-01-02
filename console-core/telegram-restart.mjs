// Перезапуск агента из Telegram: команда /restart в меню бота и кнопка «Перезапустить сейчас»
// после смены модели или ступени рассуждения (docs/ЧАТЫ.md, «Команды владельца в Telegram»).
//
// Зачем: перезапустить зависшего агента с телефона. Исполняет панель, а
// не модель агента: приёмник Telegram узнаёт команду раньше агента (console-core/telegram-commands.mjs),
// спрашивает подтверждение кнопками и отдаёт действие «restart» супервизору той же очередью
// команд, что веб-панель (enqueueCommand, runtime/commands/). Агенту команда не передаётся,
// поэтому работает и тогда, когда агент завис.
//
// Перезапуск снимает и процесс, который спрашивал. Поэтому запрос лежит файлом в каталоге
// состояния бота (RESTART_FILE): итог сообщает уже новый процесс (resume), прочитав ответ
// супервизора. Сообщает ровно один из них: запрос забирается переименованием файла (take).
import { enqueueCommand, readCommandResult, readFleetStatus } from "./agent-status.mjs";
import { callbackData, newToken } from "./telegram-command-base.mjs";
import { messageOf } from "./i18n.mjs";
import { lazyImport } from "./lazy-import.mjs";
import { serviceText } from "./service-text.mjs";

/**
 * Для вставки плагина restart v1 (console-core/plugin-patch-panel-modules.mjs): она грузит этот
 * модуль по AGENT_CONSOLE_RESTART_MODULE и зовёт createPanelRestart. Отдаёт команды владельца v2,
 * но в меню — только /restart: другие команды v1 плагину не передаёт. Модуль команд грузится
 * здесь, при вызове (он сам импортирует этот).
 */
export async function createPanelRestart(options) {
  const commands = (await lazyImport(() => import("./telegram-commands.mjs"), { log: options.log })).createPanelCommands(options);
  return commands && { ...commands, menu: (names = []) => commands.menu(names, { only: ["restart"] }) };
}

/** Запрос в каталоге состояния бота: переживает перезапуск процесса, который спрашивал. */
export const RESTART_FILE = "panel-restart.json";
/** Сколько ждать ответа супервизора после «Перезапустить»; дольше — «служба не ответила». */
export const RESTART_RESULT_MS = 3 * 60_000;
const RESULT_STEP_MS = 1000;

/**
 * Команда /restart одного бота. ctx — от telegram-commands.mjs: store (запрос с кнопками), call
 * (Bot API), say (текст с пометкой панели), target («движок:id» для супервизора) и прочее.
 */
export function createRestartCommand({
  env, target, t, say, call, log, now, store, confirmMs, edit, quiet, resultMs = RESTART_RESULT_MS, stepMs = RESULT_STEP_MS,
}) {
  const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms).unref?.(); });
  const running = () => readFleetStatus(env).running;
  // Предложение после смены настройки: её итог (prefix) остаётся в сообщении при любом исходе.
  const withPrefix = (record, text) => (record.prefix ? serviceText(`${record.prefix}\n\n${text}`, t) : say(text));
  const report = (record, ok, reason = "") => call("sendMessage", {
    chat_id: record.chatId, text: ok ? say(t("restart.telegram.done")) : say(t("restart.telegram.failed", { reason: reason || t("restart.telegram.no_answer") })),
    reply_parameters: { message_id: record.messageId, allow_sending_without_reply: true },
  }).catch(quiet("итог не отправлен"));

  // Ответ супервизора. reportOk — сообщать и об успехе: так делает новый процесс; уходящий
  // сообщает только отказ, а если его так и не сняли — что перезапуска не было.
  async function watch(record, { reportOk }) {
    const deadline = Number(record.queuedAt) + resultMs;
    let answered = null;
    for (;;) {
      answered = readCommandResult(env, record.commandId) ?? answered;
      if (answered && (reportOk || !answered.ok)) {
        const taken = store.take(record.token);
        if (taken) await report(taken, Boolean(answered.ok), String(answered.message ?? ""));
        return;
      }
      if (!(now() < deadline)) {
        const taken = store.take(record.token);
        if (taken) await report(taken, false, t(answered?.ok ? "restart.telegram.not_replaced" : "restart.telegram.no_answer"));
        return;
      }
      await sleep(stepMs);
    }
  }

  /**
   * Отданный перезапуск, чей срок ответа давно вышел, а итог так никто и не сообщил (процесс
   * сняли раньше): сообщать о нём под старым сообщением поздно — запрос убирается молча.
   */
  const stale = (record) => record?.state === "queued" && !(now() - Number(record.queuedAt) < resultMs);
  /** Перезапуск уже идёт — второй не начинать. */
  const busy = (previous) => previous?.state === "queued" && !stale(previous);

  // У нового запроса свой ключ: кнопки прежнего больше не действуют.
  async function closePrevious(previous) {
    if (!previous) return;
    const old = store.take(previous.token);
    if (old?.state === "asked") await edit(old, old.expired ?? say(t("restart.telegram.expired"))).catch(quiet("прежние кнопки не сняты"));
    else if (old) log(`прежний перезапуск (команда ${old.commandId || "-"}) остался без итога — запрос убран`);
  }

  function remember(record) {
    store.write(record);
    store.arm(record);
  }

  /** /restart: спросить владельца (кто может — уже решено). */
  async function start(message, reply) {
    if (!running()) { await reply(say(t("restart.telegram.failed", { reason: t("restart.telegram.service_down") }))); return; }
    const previous = store.read();
    if (busy(previous)) { await reply(say(t("restart.telegram.busy"))); return; }
    await closePrevious(previous);
    const token = newToken();
    const sent = await reply(say(t("restart.telegram.ask", { minutes: Math.round(confirmMs / 60_000) })), {
      reply_markup: { inline_keyboard: [[
        { text: t("restart.telegram.yes"), callback_data: callbackData("restart", "yes", token) },
        { text: t("restart.telegram.no"), callback_data: callbackData("restart", "no", token) },
      ]] },
    });
    const messageId = Number(sent?.message_id);
    if (!Number.isSafeInteger(messageId)) { log("Telegram не вернул номер сообщения с кнопками — запроса нет"); return; }
    remember({ version: 1, token, chatId: String(message.chat.id), messageId, state: "asked", askedAt: now(), expiresAt: now() + confirmMs });
  }

  /**
   * Предложить перезапуск в уже отправленном сообщении (where: { chatId, messageId }) после смены
   * настройки: prefix — её итог. Служба не запущена или перезапуск уже идёт — false (кнопок нет).
   */
  async function offer(where, prefix) {
    const previous = store.read();
    if (!running() || busy(previous)) return false;
    await closePrevious(previous);
    const token = newToken();
    const record = {
      version: 1, token, chatId: String(where.chatId), messageId: Number(where.messageId), state: "asked", askedAt: now(), expiresAt: now() + confirmMs, prefix,
      expired: serviceText(`${prefix}\n\n${t("restart.telegram.later")}`, t),
    };
    await call("editMessageText", {
      chat_id: record.chatId, message_id: record.messageId, text: withPrefix(record, t("restart.telegram.offer", { minutes: Math.round(confirmMs / 60_000) })),
      reply_markup: { inline_keyboard: [[
        { text: t("restart.telegram.now"), callback_data: callbackData("restart", "yes", token) },
        { text: t("restart.telegram.later_button"), callback_data: callbackData("restart", "no", token) },
      ]] },
    });
    remember(record);
    return true;
  }

  /** Нажатие действующей кнопки (ключ, чат, сообщение и срок уже проверены). */
  async function press(choice, record, answer) {
    if (choice === "no") {
      const taken = store.take(record.token);
      await answer();
      if (taken) await edit(taken, taken.prefix ? taken.expired : say(t("restart.telegram.cancelled"))).catch(quiet("отмена не показана"));
      return;
    }
    if (choice !== "yes") { await answer(t("telegram.command.stale")); return; }
    // Запрос забирается до первого ожидания: второе нажатие (или второе обновление, если их
    // разбирают не по одному) уже ничего не найдёт, и команда уйдёт ровно одна.
    const taken = store.take(record.token);
    if (!taken) { await answer(t("telegram.command.stale")); return; }
    await answer();
    if (!running()) {
      await edit(taken, withPrefix(taken, t("restart.telegram.failed", { reason: t("restart.telegram.service_down") }))).catch(quiet("отказ не показан"));
      return;
    }
    // «Перезапускаю» — до команды: после неё процесс могут снять в любой миг.
    await edit(taken, withPrefix(taken, t("restart.telegram.queued"))).catch(quiet("«перезапускаю» не показано"));
    let commandId = "";
    try { commandId = enqueueCommand(env, { action: "restart", target }); } catch (error) {
      log(`команда не отдана: ${error?.message ?? error}`);
      // Человеку — простыми словами; код и путь ошибки — в журнал.
      const reason = error?.key ? messageOf(error, t) : t("restart.telegram.not_queued");
      await edit(taken, withPrefix(taken, t("restart.telegram.failed", { reason }))).catch(quiet("отказ не показан"));
      return;
    }
    // Сразу за командой — отметка «отдано»: итог прочитает новый процесс, если этот снимут.
    const queued = { ...taken, state: "queued", queuedAt: now(), commandId };
    try { store.write(queued); } catch (error) { quiet("отметка не записана — итог не придёт")(error); }
    log(`владелец подтвердил перезапуск, команда ${commandId} отдана супервизору`);
    void watch(queued, { reportOk: false }).catch(quiet("ответ супервизора"));
  }

  /** Новый процесс: дождаться итога запроса прежнего или срока его кнопок. */
  async function resume() {
    const record = store.read();
    if (!record || await store.resumeAsked(record)) return;
    if (stale(record)) {
      store.take(record.token);
      log(`перезапуск (команда ${record.commandId || "-"}) остался без итога, срок давно вышел — запрос убран`);
      return;
    }
    if (record.state === "queued" && typeof record.commandId === "string" && record.commandId) {
      // Прежний процесс могли снять до правки сообщения: кнопки убрать и здесь (повтор безвреден).
      await edit(record, withPrefix(record, t("restart.telegram.queued"))).catch(quiet("кнопки не сняты (может быть, уже)"));
      await watch(record, { reportOk: true });
      return;
    }
    store.take(record.token); // вид неизвестен — убрать, чтобы не мешал следующему
  }

  return { start, offer, press, resume };
}
