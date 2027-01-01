// Пределы хода агента на локальной модели — в действие: подсказать модели, что пора заканчивать, или прервать ход. Сами счётчики — local-model.mjs (createTurnLimits).
import { translator } from "../console-core/i18n.mjs";
import { formatError, textInput } from "./bridge-util.mjs";

/** Зависимости — из объекта моста (bridge.mjs). */
export function createLimitActions(bridge) {
  const { runtime } = bridge;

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
      }).catch(() => { /* ход уже кончился — подсказывать некому */ });
    }
    return verdict;
  }

  return { applyLimit };
}
