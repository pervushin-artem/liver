// Вход своей оболочки окна Liver (shell/, Rust + системный WebView) в Node: программа спрашивает запуском
// `node shell/host.mjs <вопрос> <номер протокола>` с JSON на stdin и получает одну строку JSON. Сами ответы —
// shell/answers.mjs.
//
// Своих модулей здесь только ворота оборванного обновления (console-core/update-gate.mjs): файлы программы в этот
// миг могут быть от двух версий, и остальное грузится после проверки — как в desktop/start.mjs.
//
// Окно открывает программа на Electron (desktop/handover.mjs): замок одной копии, права администратора и выбор
// программы — её дело. Запустили оболочку саму — отсюда открывается Liver, как значком, а эта копия выходит.
// Передающей программе нужны знаки, что окно живо: они идут строками в файл LIVER_WINDOW_HANDOVER.

import { spawn } from "node:child_process";
import { closeSync, constants, openSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

import { nodePrograms, pendingUpdate, resumeEnv } from "../console-core/update-gate.mjs";

/**
 * Номер договора о вопросах и ответах — тот же, что PROTOCOL в shell/src/host.rs. Программа и панель обновляются
 * порознь, и открытое окно переживает обновление панели. Поменялся смысл вопроса или ответа — номер на единицу
 * больше, и с ним новая сборка программы (docs/РАЗРАБОТКА.md, «Сборка своей оболочки окна»).
 */
export const PROTOCOL = 2;

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

const send = (reply) => new Promise((done) => process.stdout.write(`${JSON.stringify(reply)}\n`, done));

/** Знак передающей программе. false — файла уже нет: окно передано, и читать некому; заново он не создаётся. */
function mark(file, word) {
  if (!file) return false;
  try {
    const marks = openSync(file, constants.O_WRONLY | constants.O_APPEND);
    try { writeSync(marks, `${word}\n`); } finally { closeSync(marks); }
    return true;
  } catch { return false; }
}

/** Отдать оборванное обновление resume.mjs: он дождётся выхода оболочки (ppid) и откроет Liver. true — отдано. */
function resumeWith(program, resume, args) {
  return new Promise((done) => {
    const child = spawn(program, [resume, "--wait-pid", String(process.ppid), "--open", ...args],
      { cwd: homedir(), detached: true, stdio: ["ignore", "ignore", "ignore", "ipc"], windowsHide: true, env: resumeEnv() });
    child.once("error", () => done(false));
    child.once("exit", () => done(false));
    child.once("message", () => { child.unref(); done(true); });
  });
}

/** Оболочку запустили саму, а не передали ей окно: открыть Liver обычным путём. */
async function openLiver({ hidden, viaTask }) {
  const args = [...(hidden ? ["--hidden"] : []), ...(viaTask ? ["--liver-via-task"] : [])];
  for (const program of [...nodePrograms(ROOT), process.execPath]) {
    const resume = pendingUpdate(ROOT);
    if (!resume) break;
    if (await resumeWith(program, resume, args)) return { do: "exit" };
  }
  const { openProgram } = await import("../console-core/update-recover.mjs");
  if (await openProgram(ROOT, args)) throw new Error("Liver did not start");
  return { do: "exit" };
}

async function main() {
  const [, , question, protocol] = process.argv;
  const marks = process.env.LIVER_WINDOW_HANDOVER;
  delete process.env.LIVER_WINDOW_HANDOVER; // серверу панели и остальным, кого запустит ответ, он ни к чему
  // До всего остального: вопрос другого протокола может значить другое.
  if (protocol !== String(PROTOCOL)) {
    if (question === "start") mark(marks, `broken ${JSON.stringify({ reason: `protocol: window ${protocol}, panel ${PROTOCOL}`, lasting: true })}`);
    return send({ do: "mismatch", protocol: PROTOCOL });
  }
  const lines = createInterface({ input: process.stdin });
  const input = JSON.parse(await new Promise((done, fail) => {
    lines.once("line", done);
    lines.once("close", () => fail(new Error("no input")));
  }));
  if (question === "start" && !marks && !process.env.LIVER_TEST_REPORT) return send(await openLiver(input));
  const { QUESTIONS } = await import("./answers.mjs");
  if (!Object.hasOwn(QUESTIONS, question)) throw new Error(`unknown question: ${question}`);
  // Окна не будет. Передающая программа ещё ждёт — прежнее откроет она, иначе — ответ broken.
  if (question === "broken" && mark(marks, `broken ${JSON.stringify(input)}`)) return send({ do: "quit" });
  mark(marks, question);
  const reply = await QUESTIONS[question](input, question === "guard" ? { lines } : undefined);
  return send(reply);
}

// Не is-main.mjs: до ворот своих модулей не брать. Тесты берут отсюда номер протокола.
if (/[\\/]host\.mjs$/.test(process.argv[1] ?? "")) {
  try { await main(); process.exit(0); } catch (error) {
    // Сразу, а не console.error: за строкой — выход, а труба на Windows его не ждёт. Пишется она в window.log.
    try { writeSync(2, `${new Date().toISOString()} host: ${error.stack ?? error}\n`); } catch { /* оболочка закрылась — читать некому */ }
    process.exit(1);
  }
}
