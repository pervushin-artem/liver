// Ход Codex: начать (turn/start) или добавить в идущий (turn/steer), события хода из app-server, пределы хода агента на локальной модели, вывод хода в консоль.
import { translator } from "../console-core/i18n.mjs";
import { clearUsageLimit } from "../console-core/usage-limit.mjs";
import { late } from "../console-core/wiring.mjs";
import { appServerError } from "./app-server-client.mjs";
import { telegramResponseSchema } from "./bridge-instructions.mjs";
import { delay, formatError, textInput } from "./bridge-util.mjs";
import { SHARED_SLOT } from "./chat-slots.mjs";
import { UNNUMBERED_TURN } from "./codex-threads.mjs";
import { chatKeyOfId } from "./group-chat.mjs";
import { createHelperThreads } from "./helper-threads.mjs";
import { PANEL_SERVER } from "./panel-tools.mjs";
import { PERMISSION_PROFILE_ID } from "./sandbox-profile.mjs";
import { writeTurnOrigin } from "./turn-origin.mjs";

export function parseCodexResponse(rawResponse) {
  const fallback = { message: String(rawResponse ?? "").trim(), files: [] };
  try {
    const parsed = JSON.parse(rawResponse);
    if (typeof parsed?.message !== "string" || !Array.isArray(parsed?.files)) return fallback;
    return {
      message: parsed.message.trim(),
      format: parsed.format === "markdownv2" ? "markdownv2" : "text",
      files: parsed.files.filter((path) => typeof path === "string" && path.trim()).map((path) => path.trim()),
    };
  } catch {
    return fallback;
  }
}

function statusMark(status) {
  return status === "completed" ? "✓" : status === "inProgress" ? "▶" : "·";
}

/** Зависимости — из объекта моста (bridge.mjs): значения сразу, функции других модулей — при вызове (late). */
export function createTurns(bridge) {
  const {
    approvalPolicy, busyNotice, chatStatus, effort, engineCaps, local, localModel, ownerKey, perChat,
    permissions, restart, runtime, slots, state, stateDir, streamedItemsEver, workspace,
  } = bridge;
  const {
    afterChatTurn, anyActiveTurn, buildSandboxPolicy, ensureLocalBackend, groupRelease,
    groupReserve, groupSendVerdict, groupSent, initializeCodexThread, localNoticeError,
    materializeGeneratedImage, pumpInputs, refreshUsageMirror, retryUnreadLater, rpc, saveState,
    sendLongText, slotNotSaved, stateNotSaved, telegram, trackTurnFinalization, turnModel,
  } = late(bridge, "мост Codex");

  // Агент на локальной модели: идёт подготовка шлюза перед ходом (submitToCodex).
  let localPreparing = false;

  const streamItems = new Set();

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

  /** Предел хода превышен: прервать ход; что сказать в чат — решит finalizeTurn. */
  function limitStop(context, kind) {
    if (!context?.id || context.limitStopped) return;
    context.limitStopped = kind;
    console.warn(`[пределы] ход ${context.id} остановлен (${kind}): ${JSON.stringify(context.limits.counts)}`);
    void runtime.appServer?.request("turn/interrupt", { threadId: context.threadId, turnId: context.id })
      .catch((error) => console.warn(`[пределы] прервать ход не вышло: ${formatError(error)}`));
  }

  /** Ответ счётчиков (createTurnLimits) — в действие. */
  function applyLimit(context, verdict) {
    if (!verdict || !context) return verdict;
    if (verdict.stop) limitStop(context, verdict.stop);
    else if (verdict.hint !== undefined && context.id) {
      // Подсказка модели — по-русски, как памятка: «осталось N действий, заканчивай».
      void runtime.appServer?.request("turn/steer", {
        threadId: context.threadId, expectedTurnId: context.id, clientUserMessageId: `limits-${context.id}`,
        input: [textInput(translator("ru")("codex.local.limit.hint", { left: verdict.hint }))],
      }).catch(() => {});
    }
    return verdict;
  }

  /** Отметка «идёт ход не владельца» для MCP-сервера расписаний. Не записалась — ход не начинается. */
  function markTurnOrigin(context) {
    // «Сессия на чат»: ходов несколько, отметка одна — «не владельца», пока идёт хоть один такой.
    writeTurnOrigin(stateDir, context.foreign || slots.active().some((slot) => slot.activeTurn?.foreign), { chat: chatKeyOfId(context.chatId) });
  }

  /** false — идущий ход только что закончился, сообщение не передано: ему нужен следующий. */
  async function submitToCodex(slot, chatId, messageId, input, { foreign = false } = {}) {
    refreshUsageMirror();
    // Самопроверка потока гостя не прошла: ходов в этом чате нет, пока панель не нажмёт «Перезапустить».
    if (slot.blocked) throw localNoticeError("codex.chat.blocked");
    // thread.json чата не читается: ход начал бы новый поток поверх номера прежнего — сообщение
    // ждёт в очереди, пока файл прочитается (chat-slots.mjs, ready).
    if (!slots.ready(slot)) { retryUnreadLater(); return false; }
    // Пока идёт запрос, ход может завершиться и ход слота — смениться.
    const turn = slot.activeTurn;
    if (turn?.id) {
      // Сообщение не владельца в ходе владельца — и весь ход уже не его: отметка до того, как
      // модель увидит сообщение.
      if (foreign && !turn.foreign) { turn.foreign = true; markTurnOrigin(turn); }
      try {
        await rpc("turn/steer", {
          threadId: turn.threadId,
          expectedTurnId: turn.id,
          clientUserMessageId: `telegram-${messageId}`,
          input,
        });
        turn.replyTo = messageId;
        turn.messageIds.push(messageId);
        console.log(`[steer] Сообщение #${messageId} добавлено в активный turn ${turn.id}`);
        return;
      } catch (error) {
        // app-server завершился или не ответил — это не «ход уже кончился»: отказ словами.
        // app-server завершился — ход оборван, а сообщение ждёт подъёма в очереди и уйдёт после него.
        if (error?.appServerKind === "stopped") return false;
        if (error?.appServerKind || !/active|in-flight|expected|turn/i.test(formatError(error))) throw error;
        // Ход слота не сбрасывается: turn/completed ещё придёт, и без него готовый ответ
        // этого хода никому не ушёл бы. Очередь продолжит после него.
        console.warn(`[steer] Активный ход уже завершился; сообщение подождёт следующего: ${formatError(error)}`);
        return false;
      }
    }

    // app-server завершился сам и поднимается — сообщение ждёт в очереди и уйдёт после подъёма;
    // попытки кончились — отказ словами. Остановка моста: очередь дождётся следующего запуска.
    if (!runtime.appServer) {
      if (restart.timer || restart.running || runtime.stopping) return false;
      if (restart.gaveUp) throw appServerError("failed", "Codex app-server не поднялся после всех попыток");
      if (!localModel) throw appServerError("down", "Codex app-server не запущен");
    }

    // Агент на локальной модели: шлюз жив и app-server смотрит в него (перезапуск — только
    // здесь, между ходами); классом хода шлюз ставит личку первой в очередь модели.
    // Пока готовим шлюз (ожидания ниже), ход слота ещё пуст: второе сообщение не должно
    // начать параллельный ход и второй перезапуск app-server — оно ждёт в очереди.
    if (localModel) {
      if (localPreparing) return false;
      localPreparing = true;
      let prepared = false;
      let waiting = false;
      try {
        // null — app-server перезапустится после идущих ходов других чатов: сообщение ждёт.
        waiting = (await ensureLocalBackend()) === null;
        prepared = !waiting;
      } finally {
        localPreparing = false;
        if (!prepared && !waiting) setImmediate(pumpInputs);
      }
      if (waiting) return false;
    }

    clearTimeout(slot.idleTimer);
    const context = {
      id: null,
      threadId: slot.threadId,
      slotKey: slot.key,
      // Папки ограниченного чата «сессии на чат» (null — папки агента).
      dirs: slot.limited?.dirs ?? null,
      chatId,
      replyTo: messageId,
      messageIds: [messageId],
      // Ход не владельца (группа, другой человек): ни расписаний, ни таймеров, ни писем коллегам.
      foreign,
      // Сторож петли в группе: промежуточные сообщения хода и записан ли ход в пределы.
      groupInterim: 0,
      groupCharged: false,
      finalText: "",
      files: new Set(),
      generatedFiles: new Set(),
      deliveredFiles: new Set(),
      deliveryResults: new Map(),
      deliveryResultsByFile: new Map(),
      uncertainDeliveryFiles: new Map(),
      deliveryChain: Promise.resolve(),
      midTurnFileReplyUsed: false,
      // Агент уже что-то сказал в этом ходу помимо финала: промежуточный текст, письмо
      // агенту панели, опрос (finalFallbackKey).
      spoke: false,
      attachmentTasks: [],
      suppressDelivery: false,
      // Пределы хода агента на локальной модели (engines.json, turnLimits); у Codex — нет.
      limits: localModel ? localModel.createTurnLimits(engineCaps.turnLimits) : null,
      limitStopped: null,
      limitTimer: null,
      typingTimer: setInterval(() => {
        telegram("sendChatAction", { chat_id: chatId, action: "typing" }).catch(() => {});
      }, 4000),
    };
    slot.activeTurn = context;
    let turnRequested = false;

    try {
      // «Сессия на чат»: поток чата продолжается (или начинается) перед его ходом, а не при старте.
      if (!slot.threadId) {
        await initializeCodexThread(slot);
        context.threadId = slot.threadId;
      }
      if (localModel) {
        // Класс хода — по потоку (заголовок thread-id запросов Codex): ходы чатов идут разом, и
        // личка владельца в очереди модели первой, пока идёт её ход, а не пока не начался чужой.
        const cls = localModel.turnClassOf(messageId, { chatKey: chatKeyOfId(chatId) ?? "", ownerKey });
        if (!(await localModel.postTurnClass({ port: local.port, key: local.key, cls, thread: slot.threadId }))) console.warn(`[модель] класс хода (${cls}) шлюзу не передан`);
      }
      markTurnOrigin(context);
      // Перенесённая переписка — перед первым сообщением нового потока (не в turn/steer:
      // туда она попала бы посреди хода).
      const carried = slot.record.carryOver;
      turnRequested = true;
      const response = await rpc("turn/start", {
        threadId: slot.threadId,
        clientUserMessageId: `telegram-${messageId}`,
        input: carried ? [textInput(carried), ...input] : input,
        cwd: workspace,
        approvalPolicy,
        ...(slot.limited ? { sandboxPolicy: { type: "readOnly" } } : permissions ? { permissions: PERMISSION_PROFILE_ID } : { sandboxPolicy: buildSandboxPolicy() }),
        model: turnModel(),
        // llama-server ступени и сводки рассуждений не знает (спайк 2): у local их нет.
        ...(localModel ? {} : { effort, summary: "detailed" }),
        outputSchema: telegramResponseSchema,
      });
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
      clearInterval(context.typingTimer);
      clearTimeout(context.limitTimer);
      if (slot.activeTurn === context) slot.activeTurn = null;
      // turn/start ушёл, а ответа нет (app-server завершился или не ответил): ход мог начаться и
      // оборваться — поток продолжится веткой до последнего целого хода, как после обрыва.
      if (turnRequested && error?.appServerKind && !slot.record.activeTurnId) {
        slot.record.activeTurnId = context.id ?? UNNUMBERED_TURN;
        await slots.save(slot).catch(slotNotSaved);
      }
      // turn/start не ответил, а процесс жив (идут ходы других чатов): ход мог начаться в нём и
      // идти без хозяина. Поток слота выгружается — следующий ход продолжит его веткой до последнего
      // целого хода, а события того хода ни одному ходу слота не достанутся.
      if (turnRequested && error?.appServerKind === "timeout") slots.unload(slot);
      // app-server завершился — сообщение ждёт подъёма в очереди и уйдёт после него, один раз.
      if (error?.appServerKind === "stopped") return false;
      throw error;
    }
  }

  function handleCodexNotification(message) {
    const { method, params } = message;
    // Уведомление хода — своему слоту по params.threadId (у служебных номера потока нет), запасной путь — по номеру хода.
    // Помощник агента — не его ход: в консоль, но не в чат и не концом хода.
    const slot = helperThreads.note(message) ? null : slots.slotFor(params?.threadId, params?.turnId ?? params?.turn?.id);
    const activeTurn = slot?.activeTurn ?? null;

    if (method === "turn/started") {
      if (activeTurn && !activeTurn.id) activeTurn.id = params.turn.id;
      console.log(`\n[Codex] turn ${params.turn.id} выполняется`);
      return;
    }

    if (method === "item/reasoning/summaryTextDelta") {
      streamConsole(params.itemId, "мысль", params.delta, params.turnId);
      return;
    }

    if (method === "item/commandExecution/outputDelta") {
      streamConsole(params.itemId, "вывод", params.delta, params.turnId);
      return;
    }

    if (method === "turn/plan/updated") {
      endConsoleStream();
      const plan = params.plan.map((item) => `${statusMark(item.status)} ${item.step}`).join(" | ");
      console.log(`[план] ${plan}`);
      return;
    }

    if (method === "thread/tokenUsage/updated") {
      // Одно на ответ модели (проверено исполнением, Codex 0.179): счётчик запросов хода.
      if (activeTurn?.limits) applyLimit(activeTurn, activeTurn.limits.modelRequest());
      return;
    }

    if (method === "item/started") {
      endConsoleStream();
      const item = params.item;
      // Новое действие модель начала, уже видя добавленное в ход (turn/steer): ждущие прочитаны.
      if (activeTurn) busyNotice.answered(activeTurn.chatId);
      // Инструменты панели считает runPanelTool (там же отказ повтору), остальное — здесь.
      if (activeTurn?.limits && !(item.type === "mcpToolCall" && item.server === PANEL_SERVER)) {
        const key = localModel.itemCallKey(item);
        if (key) applyLimit(activeTurn, activeTurn.limits.toolCall(key));
      }
      if (item.type === "commandExecution") console.log(`[команда] ${item.command}`);
      else if (item.type === "fileChange") console.log("[файлы] Codex применяет изменения…");
      else if (item.type === "mcpToolCall") console.log(`[инструмент] ${item.server}.${item.tool}`);
      else if (item.type === "webSearch") console.log(`[поиск] ${item.query ?? "web"}`);
      else if (item.type === "imageGeneration") console.log("[изображение] Генерация началась…");
      return;
    }

    if (method === "item/completed") {
      endConsoleStream(params.item.id);
      handleCompletedItem(params.item, activeTurn);
      streamedItemsEver.complete(params.item.id);
      return;
    }

    if (method === "turn/completed") {
      endConsoleStream();
      streamedItemsEver.endTurn(params.turn.id);
      const context = activeTurn;
      if (!context || context.id !== params.turn.id) return;
      slot.activeTurn = null;
      slot.record.activeTurnId = null;
      slot.record.lastCompletedTurnId = params.turn.id;
      if (!anyActiveTurn()) streamedItemsEver.clear();
      // Отметка «не владельца» снимается, когда таких ходов не осталось (ходы других чатов идут дальше).
      try { writeTurnOrigin(stateDir, slots.active().some((other) => other.activeTurn?.foreign)); } catch (error) { console.warn(`[ход] отметка хода не снята: ${formatError(error)}`); }
      if (params.turn.status === "completed") {
        slot.limit = null;
        if (slot.key !== SHARED_SLOT) slot.record.limit = null;
      }
      if (perChat) afterChatTurn(slot);
      // Общий слот записывается с состоянием моста ниже, слот чата — своим файлом.
      if (slot.key !== SHARED_SLOT) void slots.save(slot).catch(slotNotSaved);
      state.finalizingTurnIds = [...new Set([...state.finalizingTurnIds, params.turn.id])];
      // Ход прошёл — значит авторизация рабочая. Признак снимаем здесь, по ФАКТУ успеха,
      // а не по перезапуску моста: перезапуск разлогин не чинит и снимать метку не вправе.
      if (state.authFailure) {
        state.authFailure = null;
        console.log("[auth] Авторизация восстановлена.");
      }
      // Лимит подписки снимается так же — по успешному ходу (у неудачного его ставит finalizeTurn).
      if (params.turn.status === "completed" && clearUsageLimit(state)) console.log("[лимит] Лимит ChatGPT восстановился.");
      clearInterval(context.typingTimer);
      clearTimeout(context.limitTimer);
      trackTurnFinalization(context, params.turn);
      pumpInputs();
      return;
    }

    if (method === "warning") {
      endConsoleStream();
      console.warn(`[предупреждение] ${params.message}`);
    } else if (method === "error") {
      endConsoleStream();
      console.error(`[Codex error] ${params.error?.message ?? JSON.stringify(params)}`);
    }
  }

  function handleCompletedItem(item, activeTurn) {
    // Codex (с 0.172) может пометить ответ: показать, скрыть или заблокировать. Показываем
    // без пометки или с явным "show"; незнакомый режим — тоже «скрыт». Текст и файлы такого
    // ответа не уходят ни в Telegram, ни в журнал.
    const isWithheld = ({ moderation }) => {
      const mode = moderation?.display?.mode;
      return mode ? mode !== "show" : moderation?.moderated === true;
    };
    if (item.type === "reasoning") {
      if (Array.isArray(item.summary) && item.summary.length && !streamedItemsEver.has(item.id)) {
        console.log(`[мысль] ${item.summary.join("\n")}`);
      }
      return;
    }

    if (item.type === "commandExecution") {
      console.log(`[команда] ${item.status}; exit=${item.exitCode ?? "—"}`);
      if (activeTurn?.limits && Number.isInteger(item.exitCode) && item.exitCode !== 0) applyLimit(activeTurn, activeTurn.limits.toolFailed(localModel.itemCallKey(item)));
      return;
    }

    if (item.type === "fileChange") {
      const paths = item.changes.map((change) => change.path).filter(Boolean);
      console.log(`[файлы] ${item.status}: ${paths.join(", ") || "изменения применены"}`);
      return;
    }

    if (item.type === "mcpToolCall") {
      console.log(`[инструмент] ${item.server}.${item.tool}: ${item.status}`);
      return;
    }

    if (item.type === "imageGeneration") {
      console.log(`[изображение] ${item.status}${item.savedPath ? `: ${item.savedPath}` : ""}`);
      if (activeTurn) {
        if (item.savedPath) activeTurn.generatedFiles.add(String(item.savedPath));
        else if (item.result) {
          const context = activeTurn;
          const task = materializeGeneratedImage(item, context.dirs?.images).then((path) => context.generatedFiles.add(path));
          context.attachmentTasks.push(task);
        }
      }
      return;
    }

    if (item.type === "agentMessage") {
      if (!activeTurn) return;
      if (isWithheld(item)) {
        console.warn("[Codex] Ответ скрыт правилами безопасности Codex.");
        if (item.phase !== "commentary") activeTurn.finalText = "Ответ скрыт правилами безопасности Codex.";
        return;
      }
      if (!item.text?.trim()) return;
      if (item.phase === "commentary") {
        const commentary = parseCodexResponse(item.text);
        for (const path of commentary.files) activeTurn.files.add(path);
        if (!commentary.message) return;
        // Предел сообщений хода (local): одно место остаётся финальному ответу.
        if (activeTurn.limits && !activeTurn.limits.mayMessage()) { console.warn(`[пределы] промежуточное сообщение не отправлено: ${commentary.message.slice(0, 120)}`); return; }
        const verdict = groupSendVerdict(activeTurn, { interim: true });
        if (!verdict.ok) { console.warn(`[группы] ${activeTurn.chatId}: промежуточное сообщение не отправлено — ${verdict.reason}`); return; }
        console.log(`[Codex → Telegram] ${commentary.message}`);
        activeTurn.spoke = true;
        const context = activeTurn;
        groupReserve(context);
        void sendLongText(context.chatId, commentary.message).then(() => groupSent(context)).catch((error) => {
          groupRelease(context);
          console.error(`[commentary] ${formatError(error)}`);
        });
      } else {
        activeTurn.finalText = item.text;
      }
    }
  }

  function streamConsole(itemId, label, delta, turnId) {
    if (!streamItems.has(itemId)) {
      endConsoleStream();
      streamItems.add(itemId);
      streamedItemsEver.add(itemId, turnId);
      process.stdout.write(`[${label}] `);
    }
    process.stdout.write(delta);
  }

  function endConsoleStream(itemId = null) {
    if (itemId) {
      if (streamItems.delete(itemId)) process.stdout.write("\n");
      return;
    }
    if (streamItems.size) process.stdout.write("\n");
    streamItems.clear();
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

  return {
    applyLimit, handleCodexNotification, helpersGone: () => helperThreads.clear(),
    helpersWorking: (threadId) => helperThreads.working(threadId), submitToCodex, waitForIdle,
  };
}
