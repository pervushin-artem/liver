// Ход Codex: начать (turn/start) или добавить сообщение в идущий (turn/steer), дождаться конца ходов. События хода — turn-events.mjs.
import { late } from "../console-core/wiring.mjs";
import { appServerError } from "./app-server-client.mjs";
import { telegramResponseSchema } from "./bridge-instructions.mjs";
import { delay, formatError, textInput } from "./bridge-util.mjs";
import { UNNUMBERED_TURN } from "./codex-threads.mjs";
import { chatKeyOfId } from "./group-chat.mjs";
import { PERMISSION_PROFILE_ID } from "./sandbox-profile.mjs";
import { newTurnContext, stopTurnTimers } from "./turn-context.mjs";
import { writeTurnOrigin } from "./turn-origin.mjs";

/** Отказ turn/steer значит «ход уже кончился», а не сбой app-server. */
const turnAlreadyOver = (error) => !error?.appServerKind && /active|in-flight|expected|turn/i.test(formatError(error));

/** Зависимости — из объекта моста (bridge.mjs): значения сразу, функции других модулей — при вызове (late). */
export function createTurns(bridge) {
  const {
    approvalPolicy, effort, engineCaps, local, localModel, ownerKey, perChat,
    permissions, restart, runtime, slots, state, stateDir, workspace,
  } = bridge;
  const {
    applyLimit, buildSandboxPolicy, ensureLocalBackend, initializeCodexThread, localNoticeError,
    pumpInputs, refreshUsageMirror, retryUnreadLater, rpc, slotNotSaved, telegram, turnModel,
  } = late(bridge, "мост Codex");

  // Агент на локальной модели: идёт подготовка шлюза перед ходом (prepareLocalModel).
  let localPreparing = false;

  /** Отметка «идёт ход не владельца» для MCP-сервера расписаний. Не записалась — ход не начинается. */
  function markTurnOrigin(context) {
    // «Сессия на чат»: ходов несколько, отметка одна — «не владельца», пока идёт хоть один такой.
    writeTurnOrigin(stateDir, context.foreign || slots.active().some((slot) => slot.activeTurn?.foreign), { chat: chatKeyOfId(context.chatId) });
  }

  /** false — сообщение не передано: идущий ход только что закончился или ходу пока нельзя начаться; ему нужен следующий. */
  async function submitToCodex(slot, chatId, messageId, input, { foreign = false } = {}) {
    refreshUsageMirror();
    // Самопроверка потока гостя не прошла: ходов в этом чате нет, пока панель не нажмёт «Перезапустить».
    if (slot.blocked) throw localNoticeError("codex.chat.blocked");
    // thread.json чата не читается: ход начал бы новый поток поверх номера прежнего — сообщение
    // ждёт в очереди, пока файл прочитается (chat-slots.mjs, ready).
    if (!slots.ready(slot)) { retryUnreadLater(); return false; }
    if (slot.activeTurn?.id) return steerTurn(slot.activeTurn, messageId, input, foreign);

    // app-server завершился сам и поднимается — сообщение ждёт в очереди и уйдёт после подъёма;
    // попытки кончились — отказ словами. Остановка моста: очередь дождётся следующего запуска.
    if (!runtime.appServer) {
      if (restart.timer || restart.running || runtime.stopping) return false;
      if (restart.gaveUp) throw appServerError("failed", "Codex app-server не поднялся после всех попыток");
      if (!localModel) throw appServerError("down", "Codex app-server не запущен");
    }
    if (localModel && !(await prepareLocalModel())) return false;
    return startTurn(slot, chatId, messageId, input, foreign);
  }

  /** Сообщение — в идущий ход turn. Пока идёт запрос, ход может завершиться и ход слота — смениться. */
  async function steerTurn(turn, messageId, input, foreign) {
    // Сообщение не владельца в ходе владельца — и весь ход уже не его: отметка до того, как
    // модель увидит сообщение. Не записалась — ход остаётся владельца, и следующее такое
    // сообщение запишет её снова, а не пройдёт без отметки.
    if (foreign && !turn.foreign) { markTurnOrigin({ chatId: turn.chatId, foreign: true }); turn.foreign = true; }
    try {
      await rpc("turn/steer", {
        threadId: turn.threadId,
        expectedTurnId: turn.id,
        clientUserMessageId: `telegram-${messageId}`,
        input,
      });
    } catch (error) {
      // app-server завершился — ход оборван, а сообщение ждёт подъёма в очереди и уйдёт после него.
      if (error?.appServerKind === "stopped") return false;
      // app-server не ответил — это не «ход уже кончился»: отказ словами.
      if (!turnAlreadyOver(error)) throw error;
      // Ход слота не сбрасывается: turn/completed ещё придёт, и без него готовый ответ
      // этого хода никому не ушёл бы. Очередь продолжит после него.
      console.warn(`[steer] Активный ход уже завершился; сообщение подождёт следующего: ${formatError(error)}`);
      return false;
    }
    turn.replyTo = messageId;
    turn.messageIds.push(messageId);
    console.log(`[steer] Сообщение #${messageId} добавлено в активный turn ${turn.id}`);
  }

  /**
   * Агент на локальной модели: шлюз жив и app-server смотрит в него (перезапуск — только здесь,
   * между ходами). false — сообщение ждёт в очереди: шлюз уже готовит другое сообщение (ход слота
   * ещё пуст, и второе начало бы параллельный ход и второй перезапуск app-server) или app-server
   * перезапустится после идущих ходов других чатов.
   */
  async function prepareLocalModel() {
    if (localPreparing) return false;
    localPreparing = true;
    let failed = true;
    try {
      const ready = (await ensureLocalBackend()) !== null;
      failed = false;
      return ready;
    } finally {
      localPreparing = false;
      if (failed) setImmediate(pumpInputs);
    }
  }

  async function startTurn(slot, chatId, messageId, input, foreign) {
    clearTimeout(slot.idleTimer);
    const context = newTurnContext({
      slot, chatId, messageId, foreign,
      limits: localModel ? localModel.createTurnLimits(engineCaps.turnLimits) : null,
      sendTyping() { telegram("sendChatAction", { chat_id: chatId, action: "typing" }).catch(() => { /* «печатает» — украшение: не ушло, и ладно */ }); },
    });
    slot.activeTurn = context;
    let requested = false;
    try {
      // «Сессия на чат»: поток чата продолжается (или начинается) перед его ходом, а не при старте.
      if (!slot.threadId) {
        await initializeCodexThread(slot);
        context.threadId = slot.threadId;
      }
      if (localModel) await sendTurnClass(slot, chatId, messageId);
      markTurnOrigin(context);
      // Перенесённая переписка — перед первым сообщением нового потока (не в turn/steer:
      // туда она попала бы посреди хода).
      const carried = slot.record.carryOver;
      requested = true;
      const response = await rpc("turn/start", turnParams(slot, messageId, carried ? [textInput(carried), ...input] : input));
      context.id = response.turn.id;
      // Быстрый ход мог кончиться раньше, чем дошёл этот ответ (turn/started и turn/completed —
      // тем же куском вывода): тогда ни предела, ни отметки «ход идёт» — иначе запись потока
      // считала бы его оборванным, и следующий запуск продолжил бы разговор веткой.
      const running = slot.activeTurn === context;
      if (context.limits && running) {
        const seconds = localModel.turnSeconds(engineCaps.turnLimits, local.gateway?.backend);
        context.limitTimer = setTimeout(() => applyLimit(context, context.limits.timedOut()), seconds * 1000);
        context.limitTimer.unref?.();
      }
      if (running) slot.record.activeTurnId = context.id;
      if (carried && slot.record.carryOver === carried) slot.record.carryOver = null;
      await slots.save(slot);
      console.log(`[turn] Начат ${context.id}`);
      // «Сессия на чат»: место для ходов ещё есть — ждущие сообщения других чатов начинаются сразу,
      // а не после конца этого хода.
      if (perChat && state.queuedInputs.length) setImmediate(pumpInputs);
    } catch (error) {
      await dropTurn(slot, context, error, requested);
      // app-server завершился — сообщение ждёт подъёма в очереди и уйдёт после него, один раз.
      if (error?.appServerKind === "stopped") return false;
      throw error;
    }
  }

  /**
   * Класс хода — шлюзу, по потоку (заголовок thread-id запросов Codex): ходы чатов идут разом, и
   * личка владельца в очереди модели первой, пока идёт её ход, а не пока не начался чужой.
   */
  async function sendTurnClass(slot, chatId, messageId) {
    const cls = localModel.turnClassOf(messageId, { chatKey: chatKeyOfId(chatId) ?? "", ownerKey });
    if (!(await localModel.postTurnClass({ port: local.port, key: local.key, cls, thread: slot.threadId }))) console.warn(`[модель] класс хода (${cls}) шлюзу не передан`);
  }

  function turnParams(slot, messageId, input) {
    return {
      threadId: slot.threadId,
      clientUserMessageId: `telegram-${messageId}`,
      input,
      cwd: workspace,
      approvalPolicy,
      ...(slot.limited ? { sandboxPolicy: { type: "readOnly" } } : permissions ? { permissions: PERMISSION_PROFILE_ID } : { sandboxPolicy: buildSandboxPolicy() }),
      model: turnModel(),
      // llama-server ступени и сводки рассуждений не знает (спайк 2): у local их нет.
      ...(localModel ? {} : { effort, summary: "detailed" }),
      outputSchema: telegramResponseSchema,
    };
  }

  /** Ход не начался (requested — turn/start уже ушёл): слот свободен, а начатое без ответа помнит запись потока. */
  async function dropTurn(slot, context, error, requested) {
    stopTurnTimers(context);
    if (slot.activeTurn === context) slot.activeTurn = null;
    if (!requested || !error?.appServerKind) return;
    // Ответа нет (app-server завершился или не ответил): ход мог начаться и оборваться — поток
    // продолжится веткой до последнего целого хода, как после обрыва.
    if (!slot.record.activeTurnId) {
      slot.record.activeTurnId = context.id ?? UNNUMBERED_TURN;
      await slots.save(slot).catch(slotNotSaved);
    }
    // turn/start не ответил, а процесс жив (идут ходы других чатов): ход мог начаться в нём и
    // идти без хозяина. Поток слота выгружается — следующий ход продолжит его веткой до последнего
    // целого хода, а события того хода ни одному ходу слота не достанутся.
    if (error.appServerKind === "timeout") slots.unload(slot);
  }

  /** Ждать конца ходов: всех слотов или только слота only. */
  async function waitForIdle(timeoutMs = null, only = null) {
    const started = Date.now();
    const busy = () => (only ? (only.activeTurn ? [only] : []) : slots.active());
    while (busy().length && (timeoutMs === null || Date.now() - started < timeoutMs)) await delay(100);
    if (busy().length && timeoutMs !== null) {
      throw new Error(`turn ${busy()[0].activeTurn.id || "unknown"} не завершился за ${timeoutMs} мс`);
    }
  }

  return { submitToCodex, waitForIdle };
}
