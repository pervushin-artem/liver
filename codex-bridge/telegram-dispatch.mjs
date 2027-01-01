// Входящее из Telegram: обновление под отметкой в state.json, доступ, команды лички (/status, /new, /help), группы, передача ввода агенту сейчас или в очередь.
import { noteSeenGroup } from "../console-core/seen-groups.mjs";
import { describeMessage, messageText } from "../console-core/telegram-content.mjs";
import { senderLine } from "../console-core/telegram-gate.mjs";
import { noteUsageLimit } from "../console-core/usage-limit.mjs";
import { late } from "../console-core/wiring.mjs";
import { appServerError } from "./app-server-client.mjs";
import { say, tr } from "./bridge-texts.mjs";
import { formatError, safeErrorForTelegram, textInput } from "./bridge-util.mjs";
import { SHARED_SLOT, retireThreads } from "./chat-slots.mjs";
import { chatHeaderLine, chatKeyOfId, contextBlock, contextLine, neutralizeHeaders } from "./group-chat.mjs";

/** Текст сообщения человека: строки, похожие на строки моста, — помечены цитатой (group-chat.mjs). */
function neutralizeInput(input) {
  for (const entry of input) if (entry.type === "text") entry.text = neutralizeHeaders(entry.text);
}

function matchesCommand(text, command) {
  return text === command || text.startsWith(`${command}@`);
}

/** Зависимости — из объекта моста (bridge.mjs): значения сразу, функции других модулей — при вызове (late). */
export function createTelegramDispatch(bridge) {
  const {
    accessGate, approvalPolicy, busyNotice, chatLog, chatRouting, computerTools, effort,
    engineCaps, groupContext, inputQueue, localModel, loopGuard, networkAccess, ownedMessages,
    ownerUserId, panelCommands, perChat, restart, restartPlan, runtime, sandbox, slots, state, stateDir,
  } = bridge;
  const {
    anyActiveTurn, buildCodexInput, ensureLocalBackend, errorForOwner, initializeCodexThread,
    limitForOwner, noteAuthFailure, ownerChat, pumpInputs, reportTrouble, rpc, saveState,
    scheduleRestart, sendText, slotDirs, slotKeyFor, stateNotSaved, submitToCodex, telegram,
    turnModel, unloadSlot, waitForFinalizations, waitForIdle,
  } = late(bridge, "мост Codex");

  let submitChain = Promise.resolve();

  /**
   * Режим приватности бота (BotFather, /setprivacy): включён — в группе бот получает только команды,
   * упоминания и ответы на свои сообщения, а адресат «по имени» и контекст ему недоступны. Мост
   * пишет это в журнал и в state.json (botPrivacy) — панель показывает подсказку у групп.
   */
  async function noteGroupPrivacy(me) {
    const privacy = me?.can_read_all_group_messages === false;
    if (privacy && accessGate.groupIds().length) {
      console.warn("[группы] у бота включён режим приватности: в группе он видит только упоминания, ответы на свои сообщения и команды. Чтобы видеть всё (контекст, обращение по имени), выключите его у @BotFather: /setprivacy → Disable, затем удалите бота из группы и добавьте снова.");
    }
    if (state.botPrivacy !== privacy) {
      state.botPrivacy = privacy;
      await saveState().catch(stateNotSaved);
    }
  }

  async function dispatchTelegramUpdate(update) {
    const updateId = Number(update?.update_id);
    if (!Number.isSafeInteger(updateId) || updateId < 0) {
      throw new Error("Telegram update не содержит валидный update_id");
    }

    // The claim is durable before Telegram's offset is advanced. A controlled
    // restart therefore cannot observe a false idle window between receiving an
    // update and publishing activeTurnId. An acknowledged-but-interrupted claim
    // is reported on startup, never replayed blindly.
    if (!state.pendingDispatchUpdateIds.includes(updateId)) {
      state.pendingDispatchUpdateIds = [...state.pendingDispatchUpdateIds, updateId];
      await saveState();
    }

    if (state.updateOffset <= updateId) {
      const previousOffset = state.updateOffset;
      state.updateOffset = updateId + 1;
      try {
        await saveState();
      } catch (error) {
        state.updateOffset = previousOffset;
        throw error;
      }
    }

    let handlingResolved = false;
    try {
      await handleUpdate(update);
      handlingResolved = true;
    } catch (error) {
      console.error(`[Telegram] ${formatError(error)}`);
      const chatId = update.message?.chat?.id;
      if (chatId) {
        try {
          await reportTrouble(String(chatId), undefined, say("codex.bridge_error", { error: safeErrorForTelegram(error) }));
          handlingResolved = true;
        } catch (sendError) {
          console.error(`[Telegram] Не удалось подтвердить error-report: ${formatError(sendError)}`);
        }
      }
    } finally {
      if (handlingResolved) {
        state.pendingDispatchUpdateIds = state.pendingDispatchUpdateIds.filter((id) => id !== updateId);
        await saveState();
      }
    }
  }

  async function handleUpdate(update) {
    // Кнопки у моста — только команд владельца (console-core/telegram-commands.mjs).
    if (update.callback_query) {
      if (panelCommands?.isCallback(update.callback_query)) await panelCommands.callback(update.callback_query);
      return;
    }
    // Правка человека хода не начинает: лента просто показывает то, что теперь в чате.
    if (update.edited_message) { chatLog.edited(update.edited_message); return; }
    if (update.message_reaction) {
      const { user, chat } = update.message_reaction;
      if (user && accessGate.allows(String(user.id), chat?.type, String(chat?.id ?? ""))) chatLog.reacted(update.message_reaction);
      return;
    }
    const message = update.message;
    // Группа, где бот есть, но её нет в списке доступа: сообщение отбрасывается, как всегда, а
    // группа отмечается для карточки доступа веб-панели — тем же модулем и в том же виде, что у
    // плагина и роутера Claude (console-core/seen-groups.mjs).
    const kind = message?.chat?.type;
    if ((kind === "group" || kind === "supergroup") && !accessGate.listsGroup(message.chat.id)) {
      noteSeenGroup(stateDir, { chatId: message.chat.id, title: message.chat.title }, { log: (text) => console.warn(`[группы] ${text}`) });
    }
    if (!message?.chat?.id || !message.from?.id) return;

    const chatId = String(message.chat.id);
    const senderId = String(message.from.id);
    const chatType = message.chat.type ?? "private";
    const group = chatType === "group" || chatType === "supergroup";
    // Команды владельца (/restart, /model, /effort) исполняет панель, а не агент: до Codex они не
    // доходят; отказ — тем, кому бот отвечает.
    if (panelCommands?.isCommand(message, runtime.botUsername)) {
      await panelCommands.command(message, { known: accessGate.allows(senderId, chatType, chatId) });
      return;
    }
    // Правило плагина Claude (gateMessage): личка — по списку, группа — по своей записи groups.
    if (accessGate.gate(message, runtime.botUsername) !== "deliver") {
      console.warn(`Заблокирован Telegram sender ${senderId} в chat ${chatId}`);
      return;
    }
    const reactions = chatLog.received(message);
    if (!group) await computerTools.ownerMessage?.();
    busyNotice.received(message, slots.get(slotKeyFor(chatId, chatType))?.activeTurn ?? null);
    // «Сессия на чат»: подпись чата и время для панели (status.json); в каталог они не попадают.
    if (perChat) {
      const chatSlot = slots.ensure(slotKeyFor(chatId, chatType));
      chatSlot.label = String(group ? message.chat.title ?? "" : message.from.username ? `@${message.from.username}` : message.from.first_name ?? "").slice(0, 120);
      chatSlot.lastActivity = new Date().toISOString();
    }

    const text = (message.text ?? message.caption ?? "").trim();
    // /status, /new и /help — только в личке, как у роутера чатов: /new в группе начал бы заново
    // общий разговор агента по слову любого её участника.
    if (group) {
      if (/^\/(status|new|help|start)(?:@[A-Za-z0-9_]+)?(?:\s|$)/i.test(text)) {
        console.log(`[группы] команда ${text.split(/\s/)[0]} в группе ${chatId} — только в личке, пропущена`);
        return;
      }
      await handleGroupMessage(message, reactions);
      return;
    }
    const slot = slots.ensure(slotKeyFor(chatId, chatType));
    if (matchesCommand(text, "/status")) {
      // Чат «сессии на чат» видит своё: песочницу своего потока (у гостя — только чтение), свою
      // очередь и свой ход; о других чатах агента ему знать нечего.
      const own = perChat && slot.key !== SHARED_SLOT;
      const access = slot.limited ? "read-only" : sandbox;
      await sendText(
        chatId,
        say("codex.status", {
          model: localModel ? `${turnModel()} · ${tr(`codex.status.provider.${engineCaps.id}`)}` : turnModel(), effort: localModel ? "—" : effort, sandbox: access, approvals: approvalPolicy,
          queued: own ? state.queuedInputs.filter((item) => slotKeyFor(item.chatId, item.chatType) === slot.key).length : state.queuedInputs.length,
          thread: slot.threadId ?? slot.record.threadId,
          network: tr(!slot.limited && (networkAccess || sandbox === "danger-full-access") ? "codex.status.network_on" : "codex.status.network_off"),
          busy: tr((own ? slot.activeTurn : anyActiveTurn()) ? "codex.status.busy" : "codex.status.idle"),
        }),
        message.message_id,
      );
      return;
    }

    if (matchesCommand(text, "/help") || text === "/start") {
      await sendText(
        chatId,
        say("codex.help"),
        message.message_id,
      );
      return;
    }

    if (matchesCommand(text, "/new")) {
      // thread.json чата не читается: прежний поток неизвестен — не сбрасывать его вслепую.
      if (!slots.ready(slot)) {
        await sendText(chatId, say("codex.chat.unreadable_new"), message.message_id);
        return;
      }
      // app-server завершился и поднимается (или попытки кончились): разговор не трогаем.
      if (!runtime.appServer && (!localModel || restart.timer || restart.running || restart.gaveUp)) {
        if (restart.gaveUp) scheduleRestart(restartPlan.rearm());
        await sendText(chatId, errorForOwner(appServerError("down", "/new: Codex app-server не запущен")), message.message_id);
        return;
      }
      if (localModel && !anyActiveTurn()) {
        try { await ensureLocalBackend(); } catch (error) {
          await sendText(chatId, errorForOwner(error), message.message_id);
          return;
        }
      }
      // /new — только своему слоту: ход другого слота идёт дальше.
      if (slot.activeTurn?.id) {
        const interruptedTurn = slot.activeTurn;
        interruptedTurn.suppressDelivery = true;
        try {
          await rpc("turn/interrupt", { threadId: interruptedTurn.threadId, turnId: interruptedTurn.id });
          await waitForIdle(10000, slot);
          if (interruptedTurn.chatId !== chatId) {
            await sendText(interruptedTurn.chatId, say("codex.new.interrupted"), interruptedTurn.replyTo).catch(() => {});
          }
        } catch (error) {
          if (slot.activeTurn === interruptedTurn) interruptedTurn.suppressDelivery = false;
          await sendText(
            chatId,
            say("codex.new.failed", { error: safeErrorForTelegram(error) }),
            message.message_id,
          );
          return;
        }
      }
      await waitForFinalizations();
      // «Сессия на чат»: прежний поток этого чата отписывается (B5), соседние чаты не трогаются.
      if (perChat) await unloadSlot(slot);
      // Прежний поток — агенту и дальше (место на диске), а не «прочему».
      retireThreads(state, [slot.record.threadId, slot.record.previousThreadId]);
      if (slot.key !== SHARED_SLOT) await saveState();
      slot.record.threadId = null;
      slot.record.initialized = false;
      slot.record.activeTurnId = null;
      slot.record.lastCompletedTurnId = null;
      slot.record.carryOver = null;
      await initializeCodexThread(slot);
      await sendText(chatId, say("codex.new.done"), message.message_id);
      return;
    }

    void telegram("sendChatAction", { chat_id: chatId, action: "typing" }).catch(() => {});
    const input = await buildCodexInput(message, { inbox: slotDirs(slot).inbox });
    if (!input.length) {
      await sendText(chatId, say("codex.unsupported"), message.message_id);
      return;
    }

    neutralizeInput(input);
    if (reactions) input.push(textInput(`Реакции с прошлого сообщения: ${reactions}`));
    // Кто пишет — первой строкой: правила «только владельцу» без этого не работают.
    const sender = senderLine(message, ownerUserId);
    if (sender) input.unshift(textInput(sender));
    ownedMessages.add(chatId, message.message_id);
    await submitInput(message, input, { chatType, senderId });
  }

  /** Передать готовый ввод агенту по цепочке: сообщения одного моста — по одному. */
  async function submitInput(message, input, { chatType, senderId }) {
    const chatId = String(message.chat.id);
    const preview = input
      .filter((entry) => entry.type === "text")
      .map((entry) => entry.text)
      .join(" ")
      .replace(/\s+/g, " ")
      .slice(0, 180);
    console.log(`\n[Telegram → Codex] #${message.message_id}: ${preview || "[вложение]"}`);

    submitChain = submitChain
      .then(() => acceptInput(chatId, message.message_id, input, { chatType, senderId }))
      .catch((error) => reportSubmitFailure(chatId, message.message_id, error));
    await submitChain;
  }

  /**
   * Сообщение группы (docs/ЧАТЫ.md, «Группы у агентов под мостом Codex»). Кому оно адресовано, решает общий с роутером Claude
   * модуль (group-addressing.mjs): адресованное агенту или всем — ход, остальное — контекст: хода не
   * начинает и уходит агенту вместе со следующим адресованным ему, в порядке прихода.
   */
  async function handleGroupMessage(message, reactions) {
    const chatId = String(message.chat.id);
    const senderId = String(message.from.id);
    const chatType = message.chat.type;
    const key = chatKeyOfId(chatId);
    const fromBot = message.from.is_bot === true;
    // Кнопки «Продолжить» у общего режима нет (статуса чатов у моста пока нет): паузу петли ботов
    // снимает человек, написавший в эту группу, — переписка ботов без человека кончилась.
    if (!fromBot && loopGuard.paused(key)) loopGuard.resume(key);
    const unaddressed = chatRouting.groups?.[chatId]?.unaddressed ?? chatRouting.unaddressed ?? "all";
    const { addr, answerable } = runtime.addressing.address(key, message, { mentionPatterns: accessGate.mentionPatterns(), unaddressed });
    if (!answerable) {
      const described = describeMessage(message);
      groupContext.add(chatId, contextLine(message, addr.header, described?.text ?? messageText(message)));
      await saveState().catch(stateNotSaved);
      console.log(`[группы] ${key}: #${message.message_id} — только контекст (${addr.reason})`);
      return;
    }
    void telegram("sendChatAction", { chat_id: chatId, action: "typing" }).catch(() => {});
    const input = await buildCodexInput(message, { inbox: slotDirs(perChat ? slots.ensure(key) : null).inbox });
    if (!input.length) return;
    neutralizeInput(input);
    if (reactions) input.push(textInput(`Реакции с прошлого сообщения: ${reactions}`));
    // Порядок: контекст до сообщения, строка отправителя, строка чата, само сообщение.
    const header = chatHeaderLine(message.chat, addr.header);
    if (header) input.unshift(textInput(header));
    const sender = senderLine(message, ownerUserId);
    if (sender) input.unshift(textInput(sender));
    const context = contextBlock(groupContext.take(chatId));
    if (context) input.unshift(textInput(context));
    ownedMessages.add(chatId, message.message_id);
    await submitInput(message, input, { chatType, senderId });
  }


  async function reportSubmitFailure(chatId, messageId, error) {
    console.error(`[submit] ${formatError(error)}`);
    if (noteAuthFailure(error)) await saveState().catch(stateNotSaved);
    const limit = noteUsageLimit(state, formatError(error));
    if (limit) await saveState().catch(stateNotSaved);
    await reportTrouble(chatId, messageId, limit ? limitForOwner(limit) : errorForOwner(error)).catch(() => {});
  }

  /**
   * Сообщение не от владельца: группа или другой человек (turn-origin.mjs). Владелец — id из 2FA;
   * без 2FA — допущенный в личке, пишущий в личку (как и раньше, ему верят как владельцу).
   * Пробуждение по расписанию — владельца: завести расписание можно только в его ходе.
   */
  function foreignInput({ scheduled = false, chatType = "private", senderId = "" }) {
    if (scheduled) return false;
    if (ownerUserId) return String(senderId) !== ownerUserId;
    return chatType !== "private" || !accessGate.allows(String(senderId), "private");
  }

  /** Передать сообщение агенту сейчас или поставить в очередь (input-queue.mjs). */
  async function acceptInput(chatId, messageId, input, { scheduled = false, chatType = "private", senderId = chatId } = {}) {
    const slot = slots.ensure(slotKeyFor(chatId, chatType));
    const foreign = foreignInput({ scheduled, chatType, senderId });
    // Попытки поднять app-server кончились, а человек пишет снова — ещё один ограниченный круг, а
    // сообщение ждёт его в очереди. Пробуждение по расписанию круга не начинает: повторялось бы без конца.
    if (!runtime.appServer && restart.gaveUp && !scheduled && !runtime.stopping) scheduleRestart(restartPlan.rearm());
    if (!inputQueue.mustWait(chatId, slot.key) && (await submitToCodex(slot, chatId, messageId, input, { foreign })) !== false) return;
    const otherChat = slot.activeTurn !== null && slot.activeTurn.chatId !== chatId;
    await inputQueue.add({ chatId, chatType, senderId, messageId, input, scheduled });
    console.log(`[очередь] Сообщение #${messageId} ждёт своего хода`);
    // В группе — без служебного «занят»: группе он шум, ответ придёт своим ходом.
    if (otherChat && !scheduled && chatType === "private") {
      await sendText(chatId, say("codex.busy_other_chat"), messageId).catch(() => {});
    } else if (slot.unread && !slots.ready(slot) && !scheduled && chatType === "private") {
      await sendText(chatId, say("codex.chat.unreadable"), messageId).catch(() => {});
    }
    pumpInputs();
  }

  async function reportInterruptedDispatches() {
    const interruptedIds = state.pendingDispatchUpdateIds.filter((updateId) => updateId < state.updateOffset);
    if (!interruptedIds.length) return;
    const text = say("codex.recover.dispatch", { ids: interruptedIds.join(", ") });
    try {
      if (!ownerChat()) { console.warn(`[восстановление] ${text}`); } else await sendText(ownerChat(), text);
      state.pendingDispatchUpdateIds = state.pendingDispatchUpdateIds.filter(
        (updateId) => !interruptedIds.includes(updateId),
      );
      await saveState();
    } catch (error) {
      console.error(`[dispatch recovery] ${formatError(error)}`);
    }
  }

  return {
    acceptInput, dispatchTelegramUpdate, foreignInput, noteGroupPrivacy,
    reportInterruptedDispatches, reportSubmitFailure,
  };
}
