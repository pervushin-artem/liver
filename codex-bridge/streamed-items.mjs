// Элементы хода Codex, чей текст уже шёл в консоль потоком (turn-console.mjs, streamConsole): готовую
// мысль такого элемента мост второй раз не печатает.
//
// Элемент уходит из набора, когда завершён (item/completed), а элементы, завершения которых
// не было (ход оборван), — вместе со своим ходом (turn/completed). В «сессии на чат» ходы разных
// чатов перекрываются, и минуты «ни одного хода» может не быть неделями: уборка только по
// «ходов нет» оставляла бы такие остатки навсегда.

import { setBounded } from "../console-core/bounded.mjs";

// Запасной предел, если в уведомлении не было номера хода (такой элемент своим ходом не
// уберётся). В одном ходе идут десятки элементов; тысячи одновременно не идут никогда, поэтому
// вытеснение старейшего не вернёт вторую печать живому элементу.
export const STREAMED_ITEMS_LIMIT = 2000;

export function createStreamedItems({ limit = STREAMED_ITEMS_LIMIT } = {}) {
  const turnOf = new Map(); // id элемента → id хода (или null)
  return {
    /** Текст элемента itemId хода turnId пошёл в консоль. */
    add(itemId, turnId = null) { if (!turnOf.has(itemId)) setBounded(turnOf, itemId, turnId ?? null, limit); },
    has: (itemId) => turnOf.has(itemId),
    /** Элемент завершён: его готовый текст уже обработан. */
    complete(itemId) { turnOf.delete(itemId); },
    /** Ход завершён: его элементы, оставшиеся без завершения, больше не нужны. */
    endTurn(turnId) { for (const [itemId, turn] of turnOf) if (turn === turnId) turnOf.delete(itemId); },
    clear() { turnOf.clear(); },
    get size() { return turnOf.size; },
  };
}
