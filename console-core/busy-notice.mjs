// Панель отвечает за занятого агента (docs/ЧАТЫ.md, «Агент занят долгим действием»).
//
// Пока агент делает одно долгое дело (работа за компьютером, долгая команда), сообщения
// человека ждут конца хода: агент их не видит, и человеку кажется, что его не слышат
// (28.12.2026: три сообщения владельца за 10 минут без ответа). Если сообщение в личке ждёт
// дольше BUSY_WAIT_MS, агент всё это время занят и ничего в этот чат не написал и не прочитал
// его (вставка инструмента компьютера, chat-news.mjs), панель один раз пишет в чат: сообщение
// получено, агент занят, компьютер можно забрать Ctrl+Esc. Одно на период ожидания: следующее —
// после того, как агент напишет в этот чат или все ждущие окажутся прочитанными.
//
// Подключено у каждого отправителя Telegram: роутер чатов, мост Codex, плагин Claude общего
// режима (вставка «busy v1», console-core/plugin-reply-patch.mjs). Логика — только здесь.

import { readFleetStatus } from "./agent-status.mjs";
import { readNewsShown, sessionDelivery } from "./chat-news.mjs";
import { FALLBACK, readLanguage, translator } from "./i18n.mjs";
import { isServiceText, serviceText } from "./service-text.mjs";

/** Сколько сообщение ждёт, прежде чем панель скажет, что агент занят. */
export const BUSY_WAIT_MS = 2 * 60_000;
/** Как часто проверять ждущие сообщения. */
export const BUSY_TICK_MS = 15_000;
export const BUSY_TEXT_KEY = "busy.telegram";
/** Чатов, которые помнятся разом (личка: единицы; предел — от разрастания). */
const KEEP_CHATS = 500;
/** Ждущих сообщений одного чата, которые помнятся. */
const KEEP_MESSAGES = 50;

/** Текст панели на языке t (переводчик i18n), с пометкой «⚙️ Панель:». */
export function busyText(t = translator(FALLBACK)) {
  return serviceText(t(BUSY_TEXT_KEY), t);
}

/** Текст на языке панели: от лаунчера (AGENT_CONSOLE_LANG, у плагина), иначе из настроек; нет — запасной. */
export function panelBusyText(env = process.env) {
  const lang = String(env.AGENT_CONSOLE_LANG ?? "").trim() || readLanguage(env) || FALLBACK;
  return busyText(translator(lang));
}

/**
 * Решения о сообщениях одного бота. send(chatId) — отправить текст панели (ошибка — в журнал,
 * повтора нет); isBusy(chatId, { at, mark }) — агент всё ещё в ходе, который шёл, когда пришло
 * это сообщение (at — время прихода, mark — метка хода от received): ход, начатый позже, уже
 * получил его входом; isRead(chatId, messageId) — агент его уже видел (вставкой посреди хода
 * или входом хода). Время — now(). Одно на период: панель снова скажет, только когда агент
 * напишет в чат или все ждущие сообщения окажутся прочитанными.
 */
export function createBusyNotice({ send, isBusy = () => false, isRead = () => false, waitMs = BUSY_WAIT_MS, now = Date.now, log = () => {} }) {
  // chatId → { messages: [{ id, at, mark }] — ждущие ответа, noticed — панель уже сказала }
  const waiting = new Map();
  const answered = (chatId) => { waiting.delete(String(chatId)); };
  return {
    /**
     * Входящее, прошедшее проверку доступа; mark — идущий ход отправителя, если он его видит.
     * Только личка человека: в группе молчание законно.
     */
    received(message, mark = null) {
      if (!message?.chat || message.chat.type !== "private" || message.from?.is_bot) return;
      const chatId = String(message.chat.id);
      const entry = waiting.get(chatId) ?? { messages: [], noticed: false };
      entry.messages.push({ id: message.message_id, at: now(), mark });
      if (entry.messages.length > KEEP_MESSAGES) entry.messages.splice(0, entry.messages.length - KEEP_MESSAGES);
      waiting.delete(chatId);
      waiting.set(chatId, entry);
      if (waiting.size > KEEP_CHATS) waiting.delete(waiting.keys().next().value);
    },
    /**
     * Ответ Bot API на вызов бота (как chat-log.mjs). Агент написал или поправил своё сообщение
     * в чате — он на связи, ожидание кончилось. Не в счёт: свои тексты панели (с пометкой),
     * «печатает», реакции (реакцию ставит и сам плагин в знак получения) и правки без текста
     * (кнопки запроса разрешения).
     */
    called(method, payload) {
      const name = String(method);
      if (payload?.chat_id === undefined || name === "sendChatAction") return;
      if (!name.startsWith("send") && !(name.startsWith("edit") && (payload.text !== undefined || payload.caption !== undefined || payload.media !== undefined))) return;
      if (isServiceText(payload.text ?? payload.caption ?? "")) return;
      answered(payload.chat_id);
    },
    answered,
    /** Проверка по времени: кому пора сказать. Возвращает номера чатов, которым отправлено. */
    async tick() {
      const t = now();
      const due = [];
      for (const [chatId, entry] of [...waiting]) {
        // Прочитанное посреди хода и полученное ходом, который уже не тот (агент свободен или
        // начал новый), — не ждёт: агент его видел или ответит сам.
        entry.messages = entry.messages.filter((m) => !(t - m.at >= waitMs && (!isBusy(chatId, m) || isRead(chatId, m.id))));
        if (!entry.messages.length) { waiting.delete(chatId); continue; }
        if (entry.noticed || !entry.messages.some((m) => t - m.at >= waitMs)) continue;
        entry.noticed = true;
        due.push(chatId);
      }
      for (const chatId of due) {
        try { await send(chatId); } catch (error) { log(`занятость: в чат ${chatId} не отправлено: ${error?.message ?? error}`); }
      }
      return due;
    },
  };
}

/** Проверка по таймеру с unref: процесс не держится живым ради неё. Возвращает остановку. */
export function startBusyTicks(notice, { everyMs = BUSY_TICK_MS, log = () => {} } = {}) {
  const timer = setInterval(() => { notice.tick().catch((error) => log(`занятость: ${error?.message ?? error}`)); }, everyMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

/**
 * Работает ли агент сейчас по снимку супервизора (runtime/status.json): состояние «working».
 * Нужен там, где отправитель сам хода не видит (плагин Claude общего режима). Снимок не
 * прочесть или агента в нём нет — «не занят»: лучше промолчать, чем сказать неправду.
 */
export function agentWorking(env = process.env, { engine = env.AGENT_CONSOLE_ENGINE, agentId = env.AGENT_CONSOLE_AGENT_ID, read = readFleetStatus } = {}) {
  if (!engine || !agentId) return false;
  let fleet;
  try { fleet = read(env); } catch { return false; }
  if (!fleet?.running) return false;
  return fleet.agents.some((a) => a.key === `${engine}:${agentId}` && a.state === "working");
}

/**
 * Готовый набор для плагина Claude: отправка — функцией send(chatId, text), занятость — по
 * снимку супервизора, прочитанное — показанное вставкой инструмента компьютера (отметка
 * claude-router/computer-mcp.mjs в stateDir) или отданное модели входом хода (транскрипт).
 */
export function createPluginBusyNotice({ send, stateDir, env = process.env, log = () => {}, ticks = true, waitMs = BUSY_WAIT_MS }) {
  const delivered = stateDir ? sessionDelivery(stateDir, { env }) : () => true;
  const notice = createBusyNotice({
    send: (chatId) => send(chatId, panelBusyText(env)),
    isBusy: () => agentWorking(env),
    isRead: (chatId, messageId) => {
      const seen = stateDir ? readNewsShown(stateDir, chatId) : null;
      if (seen !== null && seen >= Number(messageId)) return true;
      return delivered(chatId, messageId);
    },
    waitMs,
    log,
  });
  if (ticks) startBusyTicks(notice, { log });
  return notice;
}
