// Опрос в чате или канале Telegram (16.12.2026: агент не мог выложить опрос в канал —
// инструмента не было, хотя Bot API умеет sendPoll). Общий для трёх отправщиков: плагин
// Claude (правка poll v1 в plugin-reply-patch.mjs), роутер чатов (chat-mcp.mjs, router.mjs)
// и мост Codex (telegram-chat-tools.mjs). Здесь — описание инструмента, проверка аргументов
// и текст итогов; куда слать и чьё сообщение — решает отправщик.
import { pollText } from "./telegram-content.mjs";

export const POLL_LIMITS = Object.freeze({ question: 300, option: 100, minOptions: 2, maxOptions: 12, explanation: 200 });

export const POLL_DESCRIPTION = "Выложить опрос в чат или канал Telegram. Варианты — от 2 до 12. quiz — номер правильного варианта (с 1): опрос станет викториной. Голоса видны людям в Telegram; итоги тебе — stop_poll: он закрывает опрос и возвращает число голосов за каждый вариант.";
export const STOP_POLL_DESCRIPTION = "Закрыть свой опрос и получить итоги: число голосов за каждый вариант. Закрытый опрос голосов больше не принимает.";

export const POLL_PROPERTIES = Object.freeze({
  question: { type: "string", minLength: 1, maxLength: POLL_LIMITS.question, description: "Вопрос, до 300 знаков." },
  options: { type: "array", minItems: POLL_LIMITS.minOptions, maxItems: POLL_LIMITS.maxOptions, items: { type: "string", minLength: 1, maxLength: POLL_LIMITS.option }, description: "Варианты ответа, 2–12, каждый до 100 знаков." },
  anonymous: { type: "boolean", description: "Анонимный (по умолчанию да). В канале опрос всегда анонимный." },
  multiple: { type: "boolean", description: "Можно выбрать несколько вариантов (не для викторины)." },
  quiz: { type: "number", description: "Викторина: номер правильного варианта, с 1." },
  explanation: { type: "string", maxLength: POLL_LIMITS.explanation, description: "Викторина: пояснение после ответа, до 200 знаков." },
});

const flag = (value) => value === true || value === "true";

/** Аргументы инструмента → поля sendPoll (без chat_id). Неверное — исключением с причиной. */
export function pollPayload(args = {}) {
  const question = String(args.question ?? "").trim();
  if (!question) throw new Error("question пустой");
  if (question.length > POLL_LIMITS.question) throw new Error(`question длиннее ${POLL_LIMITS.question} знаков`);
  const raw = Array.isArray(args.options) ? args.options : typeof args.options === "string" ? (() => { try { return JSON.parse(args.options); } catch { return []; } })() : [];
  const options = (Array.isArray(raw) ? raw : []).map((o) => String(o ?? "").trim());
  if (options.length < POLL_LIMITS.minOptions || options.length > POLL_LIMITS.maxOptions) throw new Error(`options — от ${POLL_LIMITS.minOptions} до ${POLL_LIMITS.maxOptions} вариантов`);
  if (options.some((o) => !o)) throw new Error("пустой вариант в options");
  if (options.some((o) => o.length > POLL_LIMITS.option)) throw new Error(`вариант длиннее ${POLL_LIMITS.option} знаков`);
  const payload = { question, options: options.map((text) => ({ text })), is_anonymous: args.anonymous === undefined ? true : flag(args.anonymous) };
  const quiz = args.quiz === undefined || args.quiz === null || args.quiz === "" ? null : Number(args.quiz);
  if (quiz !== null) {
    if (!Number.isInteger(quiz) || quiz < 1 || quiz > options.length) throw new Error(`quiz — номер варианта от 1 до ${options.length}`);
    if (flag(args.multiple)) throw new Error("у викторины один правильный ответ: multiple не подходит");
    Object.assign(payload, { type: "quiz", correct_option_id: quiz - 1 });
    const explanation = String(args.explanation ?? "").trim();
    if (explanation.length > POLL_LIMITS.explanation) throw new Error(`explanation длиннее ${POLL_LIMITS.explanation} знаков`);
    if (explanation) payload.explanation = explanation;
  } else {
    if (String(args.explanation ?? "").trim()) throw new Error("explanation — только у викторины (quiz)");
    if (flag(args.multiple)) payload.allows_multiple_answers = true;
  }
  return payload;
}

/** Ответ инструмента после sendPoll. */
export const pollSentText = (messageId) => `опрос отправлен (id: ${messageId}); итоги — stop_poll с этим id`;

/** Итоги закрытого опроса (ответ stopPoll — объект Poll) для модели. */
export const pollResultText = (poll) => `опрос закрыт.\n${pollText(poll ?? {})}`;
