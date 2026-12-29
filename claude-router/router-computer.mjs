// Ворота управления компьютером в личке владельца (router.mjs — корень сборки): владелец
// забрал компьютер — закрыто до его нового сообщения; сообщения посреди хода — в ответ
// инструмента компьютера. Само управление — computer.mjs в MCP-процессе сессии.
import { createShownSet } from "../console-core/chat-news.mjs";
import { STOPPED_TEXT } from "./computer.mjs";

/** Состояние ворот компьютера по чату; computerStates — общая карта объекта роутера. */
export function createComputerGate(router) {
  const { computerStates } = router;
  // Управление компьютером: владелец забрал его (кнопкой или мышью) — закрыто, пока он снова
  // не напишет в личку. Номер его последнего сообщения, а не время: часы тут ни при чём.
  function computerState(key) {
    if (!computerStates.has(key)) computerStates.set(key, { ownerSeq: 0, ownerAt: null, stoppedAt: null, stopTime: null, resumedAt: null, shown: createShownSet() });
    return computerStates.get(key);
  }
  return { computerState };
}

/**
 * Доставлены агенту сообщения (ход): владельцевы — в счёт (ownerSeq), ownerAt — когда роутер
 * ПОЛУЧИЛ из Telegram последнее из них (receivedAt), а не когда доставил: написанное до Ctrl+Esc,
 * но пролежавшее в очереди до после него, остановку не снимает и через аренду владельца не
 * пропускает (console-core/computer-lease.mjs). Не доставленные — не в счёт.
 */
export function noteOwnerDelivered(st, items) {
  const own = items.filter((i) => i.fromOwner && !i.contextOnly && !i.system);
  if (!own.length) return;
  st.ownerSeq += own.length;
  const at = Math.max(...own.map((i) => (Number.isFinite(i.receivedAt) ? i.receivedAt : Date.parse(i.ts) || 0)));
  if (at > 0) st.ownerAt = Math.max(st.ownerAt ?? 0, at);
}

/**
 * Шаг ворот компьютера (computer_gate / computer_stopped от chat-mcp.mjs). Остановку снимает
 * только сообщение владельца, полученное роутером позже неё; fresh — пришло новое (снять у
 * драйвера); ownerAt — его время.
 */
export function computerGateStep(st, tool, now = Date.now(), args = {}) {
  if (tool === "computer_stopped") {
    // Время остановки — настоящее (метка аренды от chat-mcp), а не время этого вызова, и не
    // позже уже известного: повторный computer_stopped (после перезапуска роутера, по метке)
    // не отодвигает её за сообщение владельца, которое должно её снять (27.12.2026).
    const at = Number.isFinite(args?.at) && args.at <= now ? args.at : now;
    st.stopTime = st.stoppedAt !== null && Number.isFinite(st.stopTime) ? Math.min(st.stopTime, at) : at;
    st.stoppedAt = st.ownerSeq;
    return { text: "ok" };
  }
  if (st.stoppedAt !== null && !(Number.isFinite(st.ownerAt) && st.ownerAt > (st.stopTime ?? Infinity))) return { error: STOPPED_TEXT };
  // Остановку только что сняло сообщение владельца — драйверу тоже снять (fresh), даже если
  // это сообщение уже засчитано раньше (перезапуск chat-mcp: метка осталась, ownerSeq тот же).
  const lifted = st.stoppedAt !== null;
  st.stoppedAt = null; st.stopTime = null;
  const fresh = lifted || st.ownerSeq !== st.resumedAt;
  st.resumedAt = st.ownerSeq;
  return { text: fresh ? "fresh" : "ok", ownerAt: st.ownerAt ?? null };
}

/**
 * Сообщения лички владельца, пришедшие посреди хода (они ждут в очереди до его конца), для
 * вставки в ответ инструмента компьютера (console-core/chat-news.mjs). Очередь не трогается:
 * после хода они уйдут обычной доставкой. st.shown — показанные: дважды не показывать.
 */
export function computerNews(st, queued) {
  const people = (queued ?? []).filter((i) => i && !i.system && !i.contextOnly && !i.fromBot && i.messageId);
  return st.shown.fresh(people.map((i) => ({ id: i.messageId, from: i.user || i.userId || "", text: i.text ?? "" })));
}
