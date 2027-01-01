// Сообщение группы: кому оно адресовано — агенту (ход) или другим (контекст к следующему ходу); режим приватности бота.
import { describeMessage, messageText } from "../console-core/telegram-content.mjs";
import { late } from "../console-core/wiring.mjs";
import { composeInput } from "./agent-input.mjs";
import { chatHeaderLine, chatKeyOfId, contextBlock, contextLine } from "./group-chat.mjs";

/** Зависимости — из объекта моста (bridge.mjs): значения сразу, функции других модулей — при вызове (late). */
export function createGroupInbound(bridge) {
  const {
    accessGate, chatRouting, groupContext, loopGuard, ownedMessages, ownerUserId, perChat, runtime, slots, state,
  } = bridge;
  const { buildCodexInput, saveState, slotDirs, stateNotSaved, submitInput, telegram } = late(bridge, "мост Codex");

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

  /**
   * Сообщение группы (docs/ЧАТЫ.md, «Группы у агентов под мостом Codex»). Кому оно адресовано, решает общий с роутером Claude
   * модуль (group-addressing.mjs): адресованное агенту или всем — ход, остальное — контекст: хода не
   * начинает и уходит агенту вместе со следующим адресованным ему, в порядке прихода.
   */
  async function handleGroupMessage(message, text, reactions) {
    const chatId = String(message.chat.id);
    // /status, /new и /help — только в личке, как у роутера чатов: /new в группе начал бы заново
    // общий разговор агента по слову любого её участника.
    if (/^\/(status|new|help|start)(?:@[A-Za-z0-9_]+)?(?:\s|$)/i.test(text)) {
      console.log(`[группы] команда ${text.split(/\s/)[0]} в группе ${chatId} — только в личке, пропущена`);
      return;
    }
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
    void telegram("sendChatAction", { chat_id: chatId, action: "typing" }).catch(() => { /* «печатает» — украшение: не ушло, и ладно */ });
    const input = await buildCodexInput(message, { inbox: slotDirs(perChat ? slots.ensure(key) : null).inbox });
    if (!input.length) return;
    composeInput(input, message, {
      ownerUserId, reactions, header: chatHeaderLine(message.chat, addr.header), context: contextBlock(groupContext.take(chatId)),
    });
    ownedMessages.add(chatId, message.message_id);
    await submitInput(message, input, { chatType, senderId });
  }

  return { handleGroupMessage, noteGroupPrivacy };
}
