// Есть ли у агентов принятая, но не начатая работа (pendingWork из fleet.mjs) — для супервизора
// Windows. Он спрашивает то же, что служба Linux и macOS, в двух случаях: перед сном — такого агента
// не усыпляют — и раз в минуту о лежащих: о сообщении в очереди чата, письме таймера во входящих и
// сроке расписания Codex Telegram уже не скажет, и агента поднимает супервизор.
//
//   node console-core/service/pending-work.mjs (<движок> <id агента> <каталог агента>)…
//
// Печатает true или false — по строке на агента, в том же порядке. Не прочиталось — true (как у
// pendingWork): спать с такой работой нельзя.

import { isMain } from "../platform/is-main.mjs";
import { pendingWork } from "./fleet.mjs";

/** Ответы по тройкам (движок, id, каталог); негодная тройка — true: лучше не усыпить. Без аргументов — одна такая. */
export function pendingWorkAnswers(args = [], env = process.env) {
  const answers = [];
  for (let i = 0; i < Math.max(args.length, 1); i += 3) {
    const [kind, name, stateDir] = args.slice(i, i + 3);
    answers.push(!kind || !name || !stateDir || pendingWork({ kind, name, stateDir }, { env }));
  }
  return answers;
}

if (isMain(import.meta.url)) {
  process.stdout.write(`${pendingWorkAnswers(process.argv.slice(2)).join("\n")}\n`);
}
