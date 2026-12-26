// Какой текст мост шлёт в чат в конце хода Codex, если модель не написала ответа сама.
// Ход, в котором агент уже ответил по-другому (письмо агенту панели, промежуточный
// текст, опрос), заглушки «без текстового ответа» не получает: человек видел бы её
// после каждого письма коллеге.

/**
 * @returns {string|null} ключ перевода заглушки или null — ничего не слать.
 */
export function finalFallbackKey({ sent = 0, skipped = 0, midTurnDeliveries = false, spoke = false } = {}) {
  if (sent || midTurnDeliveries) return "codex.final.file_sent";
  if (skipped) return "codex.final.file_already";
  if (spoke) return null;
  return "codex.final.empty";
}
