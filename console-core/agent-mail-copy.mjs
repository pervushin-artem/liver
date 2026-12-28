// Копия переписки агентов — в Telegram владельца (просьба владельца 13.12.2026: «переписку с
// каждым из них проверил и нашёл, кто кому что неверно поручил»).
//
// Показывает сама панель, а не агент: дословно, всегда и без расхода подписки. В чате
// получателя — «от агента…», в чате отправителя — «агенту…»; ответ коллеги — такое же
// сообщение в обратную сторону. Пишет бот каждого агента, без звука, только владельцу.
// Копия попадает и в архив чата (chat-log.mjs): агент видит её там же, где человек.
//
// Сбой показа не отменяет доставку: отправитель узнаёт о нём из ответа команды.
import { appendFileSync } from "node:fs";

import { mailLogFile, sendAgentMessage } from "./agent-mail.mjs";
import { chatLogFile, chatLogRoot, createChatLog } from "./chat-log.mjs";
import { openCodexToken } from "./codex-token.mjs";
import { engineOfAgent, guardKindOf } from "./engines.mjs";
import { readBotToken } from "./envfile.mjs";
import { getApproval, isEnrolled, readProjection, readTotpConfig } from "./guard.mjs";
import { messageOf, panelTranslator } from "./i18n.mjs";
import { stateDirOf } from "./paths.mjs";
import { apiBaseFromEnv, createTelegramApi } from "./telegram-api.mjs";
import { TELEGRAM_TEXT_LIMIT, chunkText } from "./telegram-text.mjs";
import { resolveAgent } from "./timers.mjs";

/**
 * Личка владельца у этого агента; "" — показывать некому. С 2FA список людей — только
 * одобренный кодом. Владелец в панели не назван — им считается единственный человек списка.
 */
export function ownerChatOf(agent, env = process.env) {
  const kind = guardKindOf(agent.engine);
  let projection;
  if (isEnrolled(env)) {
    const approval = getApproval(env, kind, agent.id);
    projection = approval?.valid ? approval.projection : null;
  } else ({ projection } = readProjection(kind, agent.id, { env }));
  const people = (projection?.allowFrom ?? []).map(String);
  const owner = String(readTotpConfig(env)?.ownerUserId ?? "");
  if (owner) return people.includes(owner) ? owner : "";
  return people.length === 1 && /^\d+$/.test(people[0]) ? people[0] : "";
}

async function show(agent, text, { env, fetchImpl, tokenOf }) {
  const chat = ownerChatOf(agent, env);
  if (!chat) throw new Error("no owner chat");
  const stateDir = stateDirOf(agent, env);
  const token = tokenOf ? tokenOf(agent) : engineOfAgent(agent).tokenStore === "codex-token" ? openCodexToken(stateDir, { env }) : readBotToken(stateDir);
  if (!token) throw new Error("no token");
  // Подмена адреса — только в тестах и на петле; иначе отказ, а не токен на чужой сервер.
  const base = apiBaseFromEnv(env);
  let tg;
  try { tg = createTelegramApi(token, { base, fetchImpl }); } catch { throw new Error("no token"); } // токен не того вида — как его нет
  // Тот же архив, что пишет движок: у Codex он в state — иначе копия не видна агенту в истории чата.
  const chatLog = createChatLog({ fileFor: (id) => chatLogFile(chatLogRoot(agent.engine, stateDir), id) });
  for (const part of text ? chunkText(text, TELEGRAM_TEXT_LIMIT, "newline") : []) {
    const payload = { chat_id: chat, text: part, disable_notification: true, link_preview_options: { is_disabled: true } };
    let response;
    try {
      response = await tg.request("sendMessage", payload, { timeoutMs: 10_000 });
    } catch (error) { throw new Error(`network ${error.name}`); } // наружу только класс ошибки
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const body = await response.json().catch(() => null);
    if (body?.ok) chatLog.called("sendMessage", payload, body.result);
  }
}

/** Отправить сообщение коллеге и показать его владельцу в чатах обоих агентов. → + hidden: кому не показано. */
export async function sendAgentMessageShown(message, { env = process.env, caller, now, fetchImpl = globalThis.fetch, tokenOf, send = sendAgentMessage } = {}) {
  const result = send(message, { env, ...(caller ? { caller } : {}), ...(now ? { now } : {}) });
  const t = panelTranslator(env);
  const from = resolveAgent(result.from, env);
  const to = resolveAgent(result.to, env);
  const copies = [
    [to, `${t("mail.copy.received", { name: from.purpose })}\n\n${result.text}`],
    [from, `${t("mail.copy.sent", { name: to.purpose })}\n\n${result.text}`],
  ];
  const errors = await Promise.all(copies.map(([agent, text]) => show(agent, text, { env, fetchImpl, tokenOf }).then(() => null, (error) => ({ agent: agent.id, name: agent.purpose, error: messageOf(error, t) }))));
  const hidden = errors.filter(Boolean);
  if (hidden.length) {
    try { appendFileSync(mailLogFile(env), `${JSON.stringify({ at: new Date().toISOString(), id: result.eventId, hidden })}\n`); } catch { /* журнал — не повод терять ответ */ }
  }
  return { ...result, hidden };
}
