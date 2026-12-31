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
import { messageOf, panelTranslator } from "./i18n.mjs";
import { ownerTarget, sendToOwner } from "./owner-message.mjs";
import { resolveAgent } from "./timers.mjs";

const show = async (agent, text, { env, fetchImpl, tokenOf }) => sendToOwner(ownerTarget(agent, env, { ...(tokenOf ? { tokenOf } : {}) }), text, { env, fetchImpl });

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
