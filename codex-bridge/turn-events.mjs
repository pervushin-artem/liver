// События app-server о ходе: чей это ход (слот чата или помощник агента), что с ним случилось, конец хода.
import { clearUsageLimit } from "../console-core/usage-limit.mjs";
import { late } from "../console-core/wiring.mjs";
import { formatError } from "./bridge-util.mjs";
import { SHARED_SLOT } from "./chat-slots.mjs";
import { createHelperThreads } from "./helper-threads.mjs";
import { PANEL_SERVER } from "./panel-tools.mjs";
import { itemStartedLine, planLine } from "./turn-console.mjs";
import { stopTurnTimers } from "./turn-context.mjs";
import { writeTurnOrigin } from "./turn-origin.mjs";

/** Зависимости — из объекта моста (bridge.mjs): значения сразу, функции других модулей — при вызове (late). */
export function createTurnEvents(bridge) {
  const { busyNotice, chatStatus, localModel, perChat, slots, state, stateDir, streamedItemsEver } = bridge;
  const {
    afterChatTurn, anyActiveTurn, applyLimit, endConsoleStream, handleCompletedItem, pumpInputs, saveState,
    slotNotSaved, stateNotSaved, streamConsole, trackTurnFinalization,
  } = late(bridge, "мост Codex");

  // Помощники (helper-threads.mjs): пока они работают, агент не свободен и со своим законченным ходом.
  // Общий режим читает state.json, «сессия на чат» — статус чатов.
  const helperThreads = createHelperThreads({
    isOwn: (threadId) => Boolean(slots.slotByThread(threadId)),
    onChange() {
      state.helpersActive = helperThreads.any();
      void saveState().catch(stateNotSaved);
      chatStatus?.write();
    },
  });

  function handleCodexNotification(message) {
    const { method, params } = message;
    // Уведомление хода — своему слоту по params.threadId (у служебных номера потока нет), запасной путь — по номеру хода.
    // Помощник агента — не его ход: в консоль, но не в чат и не концом хода.
    const slot = helperThreads.note(message) ? null : slots.slotFor(params?.threadId, params?.turnId ?? params?.turn?.id);
    const activeTurn = slot?.activeTurn ?? null;

    if (method === "turn/started") {
      if (activeTurn && !activeTurn.id) activeTurn.id = params.turn.id;
      console.log(`\n[Codex] turn ${params.turn.id} выполняется`);
    } else if (method === "item/reasoning/summaryTextDelta") {
      streamConsole(params.itemId, "мысль", params.delta, params.turnId);
    } else if (method === "item/commandExecution/outputDelta") {
      streamConsole(params.itemId, "вывод", params.delta, params.turnId);
    } else if (method === "turn/plan/updated") {
      endConsoleStream();
      console.log(planLine(params.plan));
    } else if (method === "thread/tokenUsage/updated") {
      // Одно на ответ модели (проверено исполнением, Codex 0.179): счётчик запросов хода.
      if (activeTurn?.limits) applyLimit(activeTurn, activeTurn.limits.modelRequest());
    } else if (method === "item/started") {
      endConsoleStream();
      // Новое действие модель начала, уже видя добавленное в ход (turn/steer): ждущие прочитаны.
      if (activeTurn) busyNotice.answered(activeTurn.chatId);
      if (activeTurn?.limits) countToolCall(activeTurn, params.item);
      const line = itemStartedLine(params.item);
      if (line) console.log(line);
    } else if (method === "item/completed") {
      endConsoleStream(params.item.id);
      handleCompletedItem(params.item, activeTurn);
      streamedItemsEver.complete(params.item.id);
    } else if (method === "turn/completed") {
      endConsoleStream();
      streamedItemsEver.endTurn(params.turn.id);
      if (activeTurn && activeTurn.id === params.turn.id) finishTurn(slot, params.turn);
    } else if (method === "warning") {
      endConsoleStream();
      console.warn(`[предупреждение] ${params.message}`);
    } else if (method === "error") {
      endConsoleStream();
      console.error(`[Codex error] ${params.error?.message ?? JSON.stringify(params)}`);
    }
  }

  /** Действие хода — в его пределы. Инструменты панели считает runPanelTool (там же отказ повтору), остальное — здесь. */
  function countToolCall(context, item) {
    if (item.type === "mcpToolCall" && item.server === PANEL_SERVER) return;
    const key = localModel.itemCallKey(item);
    if (key) applyLimit(context, context.limits.toolCall(key));
  }

  /** Ход слота кончился: слот свободен, ответ — в доставку, ждущие в очереди — дальше. */
  function finishTurn(slot, turn) {
    const context = slot.activeTurn;
    slot.activeTurn = null;
    slot.record.activeTurnId = null;
    slot.record.lastCompletedTurnId = turn.id;
    if (!anyActiveTurn()) streamedItemsEver.clear();
    // Отметка «не владельца» снимается, когда таких ходов не осталось (ходы других чатов идут дальше).
    try { writeTurnOrigin(stateDir, slots.active().some((other) => other.activeTurn?.foreign)); } catch (error) { console.warn(`[ход] отметка хода не снята: ${formatError(error)}`); }
    if (turn.status === "completed") {
      slot.limit = null;
      if (slot.key !== SHARED_SLOT) slot.record.limit = null;
    }
    if (perChat) afterChatTurn(slot);
    // Общий слот записывается с состоянием моста ниже, слот чата — своим файлом.
    if (slot.key !== SHARED_SLOT) void slots.save(slot).catch(slotNotSaved);
    state.finalizingTurnIds = [...new Set([...state.finalizingTurnIds, turn.id])];
    // Ход прошёл — значит авторизация рабочая. Признак снимаем здесь, по ФАКТУ успеха,
    // а не по перезапуску моста: перезапуск разлогин не чинит и снимать метку не вправе.
    if (state.authFailure) {
      state.authFailure = null;
      console.log("[auth] Авторизация восстановлена.");
    }
    // Лимит подписки снимается так же — по успешному ходу (у неудачного его ставит finalizeTurn).
    if (turn.status === "completed" && clearUsageLimit(state)) console.log("[лимит] Лимит ChatGPT восстановился.");
    stopTurnTimers(context);
    trackTurnFinalization(context, turn);
    pumpInputs();
  }

  return {
    handleCodexNotification, helpersGone: () => helperThreads.clear(),
    helpersWorking: (threadId) => helperThreads.working(threadId),
  };
}
