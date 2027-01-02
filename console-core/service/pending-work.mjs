// Работа агентов на диске (agent-work.mjs) — для супервизора Windows. Он спрашивает то же, что служба
// Linux и macOS, в двух случаях:
//
//   node console-core/service/pending-work.mjs sleep (<движок> <id агента> <каталог агента>)…
//     перед сном: true — есть принятая работа или не прочиталось, такого не усыпляют; false — нет;
//   node console-core/service/pending-work.mjs wake (<движок> <id агента> <каталог агента>)…
//     раз в минуту о лежащих: work, due — поднять; none — незачем; unknown — не прочиталось.
//
// Печатает по строке на агента, в том же порядке.

import { isMain } from "../platform/is-main.mjs";
import { pendingWork, wakingWork } from "./agent-work.mjs";

/** Ответы по тройкам (движок, id, каталог). Негодная тройка — «не прочиталось»; без троек — одна такая. */
export function workAnswers(question, args = [], env = process.env) {
  if (!["sleep", "wake"].includes(question)) throw new Error("pending-work.mjs: первый аргумент — sleep или wake");
  const answers = [];
  for (let i = 0; i < Math.max(args.length, 1); i += 3) {
    const [kind, name, stateDir] = args.slice(i, i + 3);
    const known = kind && name && stateDir;
    const agent = { kind, name, stateDir };
    if (question === "sleep") answers.push(!known || pendingWork(agent, { env }));
    else answers.push(known ? wakingWork(agent, { env }) : "unknown");
  }
  return answers;
}

if (isMain(import.meta.url)) {
  const [question, ...args] = process.argv.slice(2);
  process.stdout.write(`${workAnswers(question, args).join("\n")}\n`);
}
