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
import { readBotToken } from "./envfile.mjs";
import { getApproval, isEnrolled, readProjection, readTotpConfig } from "./guard.mjs";
import { panelTranslator } from "./i18n.mjs";
import { agentStateDir, codexAgentStateDir } from "./paths.mjs";
import { resolveAgent } from "./timers.mjs";

const TELEGRAM_TEXT = 4096;

/**
 * Личка владельца у этого агента; "" — показывать некому. С 2FA список людей — только
 * одобренный кодом. Владелец в панели не назван — им считается единственный человек списка.
 */
export function ownerChatOf(agent, env = process.env) {
  const kind = agent.engine === "codex" ? "codex-registry" : "claude";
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
  const codex = agent.engine === "codex";
  const stateDir = codex ? codexAgentStateDir(agent.id, env) : agentStateDir(agent.id, env);
  const token = tokenOf ? tokenOf(agent) : codex ? openCodexToken(stateDir, { env }) : readBotToken(stateDir);
  if (!token) throw new Error("no token");
  const api = String(env.AGENT_CONSOLE_TELEGRAM_API || "https://api.telegram.org").replace(/\/$/, "");
  // Тот же архив, что пишет движок: у Codex он в state — иначе копия не видна агенту в истории чата.
  const chatLog = createChatLog({ fileFor: (id) => chatLogFile(chatLogRoot(agent.engine, stateDir), id) });
  for (let at = 0; at < text.length; at += TELEGRAM_TEXT) {
    const payload = { chat_id: chat, text: text.slice(at, at + TELEGRAM_TEXT), disable_notification: true, link_preview_options: { is_disabled: true } };
    let response;
    try {
      response = await fetchImpl(`${api}/bot${token}/sendMessage`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload), signal: AbortSignal.timeout(10_000),
      });
    } catch (error) { throw new Error(`network ${error.name}`); } // в тексте ошибки fetch бывает адрес с токеном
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
  const errors = await Promise.all(copies.map(([agent, text]) => show(agent, text, { env, fetchImpl, tokenOf }).then(() => null, (error) => ({ agent: agent.id, name: agent.purpose, error: error.message }))));
  const hidden = errors.filter(Boolean);
  if (hidden.length) {
    try { appendFileSync(mailLogFile(env), `${JSON.stringify({ at: new Date().toISOString(), id: result.eventId, hidden })}\n`); } catch { /* журнал — не повод терять ответ */ }
  }
  return { ...result, hidden };
}
