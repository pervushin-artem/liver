// Решатель службы агентов Windows — постоянный процесс при супервизоре (panel/supervisor-shadow.ps1):
// строка JSON на stdin → строка JSON на stdout, по одной. Решения — windows-decide.mjs; здесь только
// обмен. Супервизора нет (stdin закрыт или порван) — выходит сразу: решатель без него не нужен.
//   node [--permission --allow-fs-read=*] console-core/service/windows-part.mjs
//
// Запускается с разрешением только читать файлы: запись, запуск программ и рабочие потоки
// закрывает сам Node, а не обещание этого кода.

import { createInterface } from "node:readline";

import { stripBom } from "../fsutil.mjs";
import { isMain } from "../platform/is-main.mjs";
import { createWindowsDecider } from "./windows-decide.mjs";

/**
 * Версия обмена. После обновления файлов решателя поднимает ещё прежний супервизор: другая версия — сбой
 * с причиной PROTOCOL, а не решения по полям, которые значат иное.
 */
export const SHADOW_PROTOCOL = 1;

/** Ответ на строку запроса; сбой прохода — ответ с видом ошибки (текст мог бы нести путь). */
export function answerLine(decider, line, { clock = () => performance.now() } = {}) {
  const started = clock();
  const request = JSON.parse(stripBom(line));
  let answer;
  try { answer = request.v === SHADOW_PROTOCOL ? decider.pass(request) : { id: request.id, error: "PROTOCOL" }; }
  catch (error) { answer = { id: request.id, error: String(error.code ?? error.name) }; }
  return JSON.stringify({ v: SHADOW_PROTOCOL, ...answer, ms: Math.round((clock() - started) * 10) / 10 });
}

if (isMain(import.meta.url)) {
  const decider = createWindowsDecider();
  process.stdout.on("error", () => process.exit(0)); // читать ответы некому
  createInterface({ input: process.stdin, crlfDelay: Infinity })
    .on("line", (line) => { if (line.trim() && line !== "\uFEFF") process.stdout.write(`${answerLine(decider, line)}\n`); })
    .on("close", () => process.exit(0));
}
