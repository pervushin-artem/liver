// Ворота запуска: прошлое обновление оборвалось — сначала вернуть целую версию (update-recover.mjs).
// Стоят первыми в desktop/start.mjs, web-panel/open.mjs и shell/host.mjs. Один файл и только Node: файлы программы в
// этот миг могут быть от двух версий, и любой свой импорт мог бы не загрузиться. По той же причине
// имена и параметры экспортов не меняются: сам запускающий файл тоже бывает от соседней версии.

import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// Программа без пути не ищется в текущей папке (Windows) — как в platform/exec-search.mjs.
process.env.NoDefaultCurrentDirectoryInExePath = "1";

/** Запущено после попытки восстановления: второй раз не пробуют — иначе круг. */
export const RESUMED_ARG = "--liver-update-resumed";
/** Код выхода resume.mjs: код прежний целиком, не вернулись только библиотеки — панель открывать можно. */
export const LIBS_LEFT = 3;
/** Сколько запуск панели ждёт чужого обновления: окно Liver ждёт ссылку минуту (desktop/panel-link.mjs). */
const WAIT_MS = 30_000;

const resumeFile = (root) => join(root, ".liver-update", "resume.mjs");
const recordFile = (root) => join(root, ".liver-update", "update.json");

/** Есть незаконченное обновление — путь к resume.mjs, иначе null. */
export function pendingUpdate(root) {
  const resume = resumeFile(root);
  return existsSync(recordFile(root)) && existsSync(resume) ? resume : null;
}

/**
 * Окружение для resume.mjs: без отдельного Node его выполняет сам Electron, а без переменной он открылся
 * бы окном и не вышел. Настоящему Node она не мешает, до программы Liver не доходит (openProgram).
 */
export const resumeEnv = () => ({ ...process.env, ELECTRON_RUN_AS_NODE: "1" });

/** Чем запустить восстановление из окна (у Electron своего отдельного Node нет): по порядку. */
export function nodePrograms(root) {
  let node = null;
  try { node = JSON.parse(readFileSync(recordFile(root), "utf8")).node; } catch { /* найдётся другой Node */ }
  const own = [join(root, "runtime", "node", "node.exe"), join(root, "runtime", "node", "bin", "node")].find((file) => existsSync(file));
  return [node, own, "node"].filter(Boolean);
}

/**
 * Поставленная версия ещё не подтвердила, что работает, а её сторож мог пропасть вместе с питанием — запустить
 * его снова (console-core/update-trial.mjs). Сторож жив — лишний увидит замок и выйдет.
 */
export function watchTrialAgain(root) {
  if (!existsSync(join(root, ".liver-update", "trial.json")) || !existsSync(resumeFile(root))) return;
  spawn(process.execPath, [resumeFile(root), "--trial"], { cwd: homedir(), detached: true, stdio: "ignore", windowsHide: true, env: resumeEnv() })
    .on("error", () => { /* без сторожа версия всё равно подтверждает себя сама */ }).unref();
}

/**
 * Перед запуском панели. running() — отвечает ли уже её сервер: тогда человек попадает в работающую
 * панель сразу, а восстановление пробует рядом. → null — запускать панель дальше; число — выйти с ним.
 */
export async function openGate({ root, argv = process.argv, running }) {
  const resume = argv.includes(RESUMED_ARG) ? null : pendingUpdate(root);
  if (!resume) { watchTrialAgain(root); return null; }
  const options = { cwd: homedir(), windowsHide: true, env: resumeEnv() };
  // Не загрузилось — файлы от двух версий: узнать нельзя, значит, восстанавливать.
  if (await running().catch(() => false)) {
    spawn(process.execPath, [resume, "--wait", "0"], { ...options, detached: true, stdio: "ignore", windowsHide: true }).on("error", () => { /* попробует следующий запуск */ }).unref();
    return null;
  }
  const done = spawnSync(process.execPath, [resume, "--wait", String(WAIT_MS)], { ...options, encoding: "utf8", stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
  // Записи уже нет — вернул кто-то другой, и resume.mjs убран у нас из-под рук: это не отказ.
  if (done.status !== 0 && done.status !== LIBS_LEFT && existsSync(recordFile(root))) {
    console.error(String(done.stderr ?? "").trim().split(/\r?\n/).at(-1) || String(done.error?.message ?? done.signal));
    return 1;
  }
  // Заново, а не дальше: этот процесс уже мог загрузить файлы от двух версий.
  return spawnSync(process.execPath, [...argv.slice(1), RESUMED_ARG], { stdio: "inherit", windowsHide: true, env: process.versions.electron ? resumeEnv() : process.env }).status ?? 1;
}
