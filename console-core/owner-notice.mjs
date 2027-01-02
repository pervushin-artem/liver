// Одно сообщение панели её владельцу — о самой панели, а не об агенте: новая версия не заработала и вернулась
// прежняя (update-trial.mjs). Своего бота у панели нет, поэтому пишет бот первого агента, у которого есть личка
// владельца и живой токен; не дошло через него — следующий. Дошло или могло дойти — больше никому: дубля не будет.
//
//   node console-core/owner-notice.mjs <ключ словаря> [<параметры JSON>]
//
// Код 0 — отправлено (или могло дойти), 1 — писать некому или Telegram не ответил.

import { setTimeout as sleep } from "node:timers/promises";

import { registryOrNull } from "./config.mjs";
import { panelTranslator } from "./i18n.mjs";
import { ownerTarget, sendToOwner } from "./owner-message.mjs";
import { isMain } from "./platform/is-main.mjs";
import { serviceText } from "./service-text.mjs";

/** Сразу после перезапуска сети может ещё не быть. */
const RETRY_MS = [5_000, 30_000, 120_000];

/** → ушло ли сообщение. agents, target, send, wait — подмены в тестах. */
export async function notifyOwner(key, params = {}, { env = process.env, agents = registryOrNull(env)?.agents ?? [], target = ownerTarget, send = sendToOwner, wait = sleep } = {}) {
  const t = panelTranslator(env);
  const text = serviceText(t(key, params), t);
  for (const delay of [...RETRY_MS, null]) {
    let again = false;
    for (const agent of agents) {
      try { await send(target(agent, env), text, { env }); return true; } catch (error) {
        if (error?.kind === "uncertain") return true;
        again ||= error?.kind === "network" || error?.kind === "flood";
      }
    }
    if (!again || delay === null) return false;
    await wait(delay);
  }
  return false;
}

if (isMain(import.meta.url)) {
  const [key, params = "{}"] = process.argv.slice(2);
  process.exitCode = await notifyOwner(key, JSON.parse(params)) ? 0 : 1;
}
