// Конец хода: доставка финального ответа и файлов в Telegram под отметкой в state.json (finalizingTurnIds), ожидание доставок при остановке, отчёт об оборванных после перезапуска.
import { noteUsageLimit } from "../console-core/usage-limit.mjs";
import { late } from "../console-core/wiring.mjs";
import { say, tr } from "./bridge-texts.mjs";
import { delay, formatError, safeErrorForTelegram } from "./bridge-util.mjs";
import { SHARED_SLOT } from "./chat-slots.mjs";
import { finalFallbackKey, finalReplyText, parseCodexResponse } from "./final-reply.mjs";
import { isGroupChatId } from "./group-chat.mjs";

function claimsAttachment(text) {
  return /(прикрепил(?:а|и)?|отправил(?:а|и)?\s+(?:вам\s+)?(?:файл|картин|изображ|документ)|attached|sent\s+(?:the\s+)?(?:file|image|document))/iu.test(text);
}

/** Зависимости — из объекта моста (bridge.mjs): значения сразу, функции других модулей — при вызове (late). */
export function createTurnFinalization(bridge) {
  const { engineCaps, finalizationTasks, slots, state } = bridge;
  const {
    deliverFiles, errorForOwner, groupSendVerdict, groupSent, limitForOwner, loginAccepted, noteAuthFailure,
    noteDroppedFinal, ownerChat, reportTrouble, saveState, sendLongText, sendText, slotNotSaved,
    stateNotSaved,
  } = late(bridge, "мост Codex");

  function trackTurnFinalization(context, turn) {
    const task = (async () => {
      let deliveryResolved = false;
      // Persist the guard before the first Telegram effect. A transient state
      // write failure pauses this tracked task instead of silently discarding the
      // answer or sending without a restart guard. Shutdown and /new drain the
      // same task, so neither can overtake the retry loop.
      await persistFinalizationGuard(turn.id);
      try {
        await finalizeTurn(context, turn);
        deliveryResolved = true;
      } catch (error) {
        console.error(`[delivery] ${formatError(error)}`);
        try {
          await reportTrouble(
            context.chatId,
            context.replyTo,
            say("codex.delivery_error", { error: safeErrorForTelegram(error) }),
          );
          deliveryResolved = true;
        } catch (sendError) {
          console.error(`[delivery] ${formatError(sendError)}`);
        }
      } finally {
        if (deliveryResolved) {
          state.finalizingTurnIds = state.finalizingTurnIds.filter((turnId) => turnId !== turn.id);
        }
        await saveState().catch((error) => { if (!error?.noted) console.warn(`[state] ${formatError(error)}`); });
      }
    })();
    finalizationTasks.add(task);
    void task.finally(() => finalizationTasks.delete(task));
    return task;
  }

  async function persistFinalizationGuard(turnId) {
    if (!state.finalizingTurnIds.includes(turnId)) {
      state.finalizingTurnIds = [...state.finalizingTurnIds, turnId];
    }
    let attempt = 0;
    while (state.finalizingTurnIds.includes(turnId)) {
      try {
        await saveState();
        return;
      } catch (error) {
        attempt++;
        const retryMs = Math.min(30_000, 500 * (2 ** Math.min(attempt - 1, 6)));
        console.error(
          `[state] Не удалось сохранить guard финальной доставки turn ${turnId}; повтор через ${retryMs} мс: ${formatError(error)}`,
        );
        await delay(retryMs);
      }
    }
    throw new Error(`guard финальной доставки turn ${turnId} был снят до его сохранения`);
  }

  async function finalizeTurn(context, turn) {
    await Promise.allSettled(context.attachmentTasks);
    await context.deliveryChain.catch(() => {});
    console.log(`[turn] ${turn.id}: ${turn.status}`);
    if (context.suppressDelivery) return;
    // Ход остановлен пределом (local): вместо обрывка ответа — что случилось.
    if (context.limitStopped) {
      // Последняя остановка пределом — для карточки агента в панели (web-panel/server-state.mjs codexBridgeState).
      state.localModels = { ...state.localModels, lastLimit: { kind: context.limitStopped, at: new Date().toISOString() } };
      await saveState().catch(stateNotSaved);
      await sendText(context.chatId, say(`codex.local.limit.${context.limitStopped}`, engineCaps.turnLimits), context.replyTo);
      return;
    }

    if (turn.status === "failed") {
      const failure = turn.error?.message ?? "неизвестная ошибка";
      const limit = noteUsageLimit(state, failure);
      if (!limit && noteAuthFailure(failure)) await saveState().catch(stateNotSaved);
      if (limit) {
        loginAccepted();
        // Чат «сессии на чат» — «ЛИМИТ» до срока (status.json), как у роутера Claude.
        const limited = slots.get(context.slotKey);
        if (limited) limited.limit = limit;
        // Чат помнит свой лимит и после перезапуска моста (thread.json).
        if (limited && limited.key !== SHARED_SLOT) {
          limited.record.limit = { at: limit.at ?? null, until: limit.until ?? null };
          await slots.save(limited).catch(slotNotSaved);
        }
        console.log(`[лимит] Лимит ChatGPT исчерпан${limit.until ? ` до ${new Date(limit.until).toLocaleString()}` : ""}.`);
        await saveState().catch(stateNotSaved);
      }
      await reportTrouble(context.chatId, context.replyTo, limit ? limitForOwner(limit) : errorForOwner(failure));
      return;
    }

    // Группа на паузе петли ботов (её поставили, пока шёл ход): финальный ответ и его файлы не
    // уходят. Не молча: журнал и state.json (панель показывает паузу у групп агента).
    const paused = groupSendVerdict(context, { interim: false });
    if (!paused.ok) {
      noteDroppedFinal(context, paused.reason);
      return;
    }

    const response = parseCodexResponse(context.finalText);
    // После первого осознанного mid-turn reply генерации считаются кандидатами, а
    // не неявными вложениями. Иначе отклонённые варианты утекут оператору в финале.
    const implicitGeneratedFiles = context.midTurnFileReplyUsed ? [] : [...context.generatedFiles];
    const hadMidTurnDeliveries = context.deliveredFiles.size > 0;
    const delivery = await deliverFiles(
      context.chatId,
      [...response.files, ...context.files, ...implicitGeneratedFiles],
      context.replyTo,
      context.threadId,
      context.deliveredFiles,
      context.uncertainDeliveryFiles,
      context.id,
      context.dirs,
    );
    // В группе промолчать — нормально: пустой ответ без файлов не отправляет ничего (ни заглушки).
    const group = isGroupChatId(context.chatId);
    const fallback = response.message || group ? null : finalFallbackKey({
      sent: delivery.sent,
      skipped: delivery.errors.length ? 0 : delivery.skipped,
      midTurnDeliveries: hadMidTurnDeliveries,
      spoke: context.spoke,
    });
    let text = finalReplyText({ message: response.message, fallbackKey: fallback, t: tr });
    // Предупреждение моста — отдельным сообщением: в разметке агента оно бы её сломало.
    let warning = "";
    if (delivery.errors.length) {
      warning = say("codex.final.files_failed", { count: delivery.errors.length, errors: delivery.errors.join("; ") });
    } else if (!delivery.sent && !delivery.skipped && !hadMidTurnDeliveries && claimsAttachment(text)) {
      warning = say("codex.final.not_attached");
    }

    // Финальному ответу место в группе есть всегда (groupSendVerdict): промежуточные его не съедают.
    if (delivery.sent) groupSent(context);
    if (text) {
      await sendLongText(context.chatId, text, context.replyTo, { format: response.message ? response.format : "text" });
      groupSent(context);
    }
    // В группе — без текста ошибок вложений: подробности владельцу (reportTrouble).
    if (warning && group && delivery.errors.length) await reportTrouble(context.chatId, undefined, warning);
    else if (warning) await sendLongText(context.chatId, warning);
    console.log(
      `[Telegram] Ответ отправлен${delivery.sent ? `; новых файлов: ${delivery.sent}` : ""}${delivery.skipped ? `; уже доставлено: ${delivery.skipped}` : ""}.`,
    );
  }

  async function waitForFinalizations() {
    while (finalizationTasks.size) {
      await Promise.allSettled([...finalizationTasks]);
    }
  }

  async function reportInterruptedFinalizations() {
    if (!state.finalizingTurnIds.length) return;
    const turnIds = [...state.finalizingTurnIds];
    const text = say("codex.recover.finalize", { ids: turnIds.join(", ") });
    try {
      if (!ownerChat()) { console.warn(`[восстановление] ${text}`); } else await sendText(ownerChat(), text);
      state.finalizingTurnIds = state.finalizingTurnIds.filter((turnId) => !turnIds.includes(turnId));
      await saveState();
    } catch (error) {
      console.error(`[delivery recovery] ${formatError(error)}`);
    }
  }

  return {
    reportInterruptedFinalizations, trackTurnFinalization, waitForFinalizations,
  };
}
