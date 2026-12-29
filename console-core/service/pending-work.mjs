// Есть ли у агента принятая, но не начатая работа (pendingWork из fleet.mjs) — для супервизора
// Windows: перед сном он спрашивает то же, что служба Linux и macOS, и не усыпляет агента,
// которого Telegram уже не разбудит (сообщение принято в очередь чата, письмо таймера во
// входящих, срок расписания Codex).
//
//   node console-core/service/pending-work.mjs <движок> <id агента> <каталог агента>
//
// Печатает true или false. Не прочиталось — true (как у pendingWork): спать с такой работой нельзя.

import { isMain } from "../platform/is-main.mjs";
import { pendingWork } from "./fleet.mjs";

/** Ответ для агента {движок, id, каталог}; негодные аргументы — true: лучше не усыпить. */
export function pendingWorkAnswer([kind, name, stateDir] = [], env = process.env) {
  if (!kind || !name || !stateDir) return true;
  return pendingWork({ kind, name, stateDir }, { env });
}

if (isMain(import.meta.url)) {
  process.stdout.write(`${pendingWorkAnswer(process.argv.slice(2))}\n`);
}
