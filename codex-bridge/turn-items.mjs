// Законченный элемент хода Codex: промежуточный текст — в чат, финальный ответ и картинки — в ход (их доставит turn-finalization.mjs), строка — в консоль.
import { late } from "../console-core/wiring.mjs";
import { formatError } from "./bridge-util.mjs";
import { parseCodexResponse } from "./final-reply.mjs";
import { itemFinishedLine } from "./turn-console.mjs";

/**
 * Скрыт ли ответ правилами безопасности. Codex (с 0.172) может пометить ответ: показать, скрыть
 * или заблокировать. Показываем без пометки или с явным "show"; незнакомый режим — тоже «скрыт».
 * Текст и файлы такого ответа не уходят ни в Telegram, ни в журнал.
 */
export function isWithheld({ moderation }) {
  const mode = moderation?.display?.mode;
  return mode ? mode !== "show" : moderation?.moderated === true;
}

/** Зависимости — из объекта моста (bridge.mjs): значения сразу, функции других модулей — при вызове (late). */
export function createTurnItems(bridge) {
  const { localModel, streamedItemsEver } = bridge;
  const {
    applyLimit, groupRelease, groupReserve, groupSendVerdict, groupSent, materializeGeneratedImage, sendLongText,
  } = late(bridge, "мост Codex");

  function handleCompletedItem(item, activeTurn) {
    const line = itemFinishedLine(item, { streamed: streamedItemsEver.has(item.id) });
    if (line) console.log(line);
    if (!activeTurn) return;
    if (item.type === "commandExecution") {
      if (activeTurn.limits && Number.isInteger(item.exitCode) && item.exitCode !== 0) applyLimit(activeTurn, activeTurn.limits.toolFailed(localModel.itemCallKey(item)));
    } else if (item.type === "imageGeneration") noteGeneratedImage(item, activeTurn);
    else if (item.type === "agentMessage") noteAgentMessage(item, activeTurn);
  }

  /** Картинка хода: файл Codex — сразу, присланная содержимым — когда запишется. */
  function noteGeneratedImage(item, context) {
    if (item.savedPath) context.generatedFiles.add(String(item.savedPath));
    else if (item.result) {
      context.attachmentTasks.push(materializeGeneratedImage(item, context.dirs?.images).then((path) => context.generatedFiles.add(path)));
    }
  }

  function noteAgentMessage(item, context) {
    if (isWithheld(item)) {
      console.warn("[Codex] Ответ скрыт правилами безопасности Codex.");
      if (item.phase !== "commentary") context.finalText = "Ответ скрыт правилами безопасности Codex.";
      return;
    }
    if (!item.text?.trim()) return;
    if (item.phase === "commentary") sendCommentary(context, parseCodexResponse(item.text));
    else context.finalText = item.text;
  }

  /** Промежуточный текст хода — в чат сразу; его файлы — с финальным ответом. */
  function sendCommentary(context, { message, files }) {
    for (const path of files) context.files.add(path);
    if (!message) return;
    // Предел сообщений хода (local): одно место остаётся финальному ответу.
    if (context.limits && !context.limits.mayMessage()) { console.warn(`[пределы] промежуточное сообщение не отправлено: ${message.slice(0, 120)}`); return; }
    const verdict = groupSendVerdict(context, { interim: true });
    if (!verdict.ok) { console.warn(`[группы] ${context.chatId}: промежуточное сообщение не отправлено — ${verdict.reason}`); return; }
    console.log(`[Codex → Telegram] ${message}`);
    context.spoke = true;
    groupReserve(context);
    void sendLongText(context.chatId, message).then(() => groupSent(context)).catch((error) => {
      groupRelease(context);
      console.error(`[commentary] ${formatError(error)}`);
    });
  }

  return { handleCompletedItem };
}
