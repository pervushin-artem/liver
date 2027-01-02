// Просьба агента о самой панели: владелец сказал ему словами «перезапусти Liver», агент готовит действие
// одной командой, а владелец в своей личке получает вопрос с кнопкой. Сам агент не включает ничего: пока
// кнопку не нажал владелец, службе не отдано ни слова. Обманутый чужим письмом агент добьётся только
// лишнего вопроса, и тех — не больше ASKS_PER_HOUR в час.
//
// Агент Claude зовёт команду таймеров панели (timers-cli.mjs: liver <действие>), Codex — инструмент моста
// AgentMessage с адресом «liver:». Кнопку обслуживает тот же обработчик, что /liver (telegram-liver.mjs):
// запрос ложится в его файл, и открыт у агента всегда один. Нажатие здесь ещё не подтверждение: бот переспросит
// своими словами (там же, confirming).
import { join } from "node:path";

import { weakCaller } from "./caller.mjs";
import { chatLogRoot } from "./chat-log.mjs";
import { withFileLock } from "./file-lock.mjs";
import { foreignOrigin, hasForeign, whoText } from "./foreign-log.mjs";
import { TextError, panelTranslator, translator } from "./i18n.mjs";
import { LIVER_ACTIONS, askText, liverAction, liverFacts, mayRun } from "./liver-actions.mjs";
import { appendLog, linesFromEnd } from "./log-file.mjs";
import { ownerTarget, sendToOwner } from "./owner-message.mjs";
import { consoleHome } from "./paths.mjs";
import { serviceText } from "./service-text.mjs";
import { LIVER_FILE, commandOwnerOf, createButtonStore, newToken } from "./telegram-command-base.mjs";
import { confirmKeyboard, liverBusy } from "./telegram-liver.mjs";
import { callerFromEnv, resolveAgent } from "./timers.mjs";

const ASKS_PER_HOUR = 3;
/** Вопрос приходит без спроса: владелец может увидеть его не сразу. */
const ASK_MS = 10 * 60_000;
const HOUR_MS = 60 * 60_000;

const asksLog = (env) => join(consoleHome(env), "runtime", "liver-asks.jsonl");

function askedSince(env, agentId, since) {
  let count = 0;
  for (const line of linesFromEnd(asksLog(env))) {
    let entry;
    try { entry = JSON.parse(line); } catch { continue; } // оборванная строка
    if (!(Date.parse(entry?.at) > since)) break;
    if (entry.agent === agentId) count++;
  }
  return count;
}

/** Кто просит: агент панели из разговора с владельцем и не на слабой модели. */
function askerOf(caller, env) {
  if (caller.kind !== "agent") throw new TextError("liver.ask.not_agent");
  if (caller.chat && !caller.chatOwner) throw new TextError("liver.ask.foreign_chat");
  const agent = resolveAgent(caller.agentId, env);
  if (!agent?.stateDir) throw new TextError("mail.error.no_agent", { id: caller.agentId });
  if (weakCaller({ ...env, AGENT_CONSOLE_AGENT_ID: agent.id })) throw new TextError("liver.ask.weak");
  return agent;
}

/** Попросить владельца о действии LIVER_ACTIONS. → что сказать агенту; отказ — TextError. */
export async function askLiver(actionId, { env = process.env, caller = callerFromEnv(env), now = Date.now, send = sendToOwner } = {}) {
  const agent = askerOf(caller, env);
  const action = liverAction(String(actionId ?? "").trim());
  if (!action) throw new TextError("liver.ask.unknown", { actions: LIVER_ACTIONS.map(({ id }) => id).join(", ") });
  const facts = liverFacts(env);
  if (!facts.running) throw new TextError("liver.status.service.down");
  if (!mayRun(action, facts)) throw new TextError("liver.telegram.nothing");
  const target = ownerTarget(agent, env);
  // Нажать сможет только тот, кого владельцем считает приёмник: другому кнопка ни к чему.
  if (!target.chat || target.chat !== commandOwnerOf(agent, env)) throw new TextError("liver.ask.no_owner");
  const store = createButtonStore({ file: join(chatLogRoot(agent.engine, agent.stateDir), LIVER_FILE), now, log: () => {}, onExpire: () => {} });

  // Проверка, счёт и запись — одним делом: просьбы, посланные разом, предел не обойдут и друг друга не затрут.
  // Считается и неотправленная. Номер сообщения дописывается потом, если запрос всё ещё наш.
  const token = newToken();
  const draft = { version: 1, token, chatId: target.chat, messageId: 0, state: "asked", step: "request", action: action.id, askedAt: now(), expiresAt: now() + ASK_MS };
  const locked = (fn) => withFileLock(join(consoleHome(env), "runtime", `liver-ask-${agent.id}.lock`), fn, { busy: () => new TextError("liver.ask.waiting") });
  locked(() => {
    const open = store.read();
    if (liverBusy(env, open, now())) throw new TextError("liver.telegram.busy");
    if (open?.state === "asked" && now() < open.expiresAt) throw new TextError("liver.ask.waiting");
    if (askedSince(env, agent.id, now() - HOUR_MS) >= ASKS_PER_HOUR) throw new TextError("liver.ask.rate", { max: ASKS_PER_HOUR });
    appendLog(asksLog(env), `${JSON.stringify({ at: new Date(now()).toISOString(), agent: agent.id, action: action.id })}\n`);
    store.write(draft);
  });

  const t = panelTranslator(env);
  const origin = foreignOrigin(agent.id, { env, now: new Date(now()) });
  const text = [
    t("liver.ask.head", { name: agent.purpose }), askText(action, facts, t),
    ...(hasForeign(origin) ? [t("liver.ask.foreign", { who: whoText(origin, t) || t("timer.origin.who_unknown") })] : []),
    t("liver.ask.next", { minutes: ASK_MS / 60_000 }),
  ].join("\n\n");
  let messageId = null;
  try { messageId = await send(target, serviceText(text, t), { env, silent: false, replyMarkup: confirmKeyboard(action, token, t) }); }
  finally {
    locked(() => {
      const ours = store.take(token);
      if (ours && messageId) store.write({ ...ours, messageId });
      else if (messageId) throw new TextError("liver.ask.replaced");
    });
  }
  if (!messageId) throw new TextError("liver.ask.not_sent");
  return translator("ru")("liver.ask.sent", { action: translator("ru")(`liver.action.${action.id}.button`) });
}
