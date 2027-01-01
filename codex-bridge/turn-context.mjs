// Идущий ход одним объектом (slot.activeTurn): кому ответ, что собрано, что уже доставлено, пределы и таймеры хода.

const TYPING_MS = 4000;

/** limits — счётчики хода агента на локальной модели (local-model.mjs), у Codex — null. sendTyping() — показать в чате «печатает». */
export function newTurnContext({ slot, chatId, messageId, foreign, limits, sendTyping }) {
  return {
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
    limits,
    limitStopped: null,
    limitTimer: null,
    typingTimer: setInterval(sendTyping, TYPING_MS),
  };
}

/** Ход кончился или не начался: «печатает» и срок хода больше не нужны. */
export function stopTurnTimers(context) {
  clearInterval(context.typingTimer);
  clearTimeout(context.limitTimer);
}
