// Windows: с какими правами работают окно Liver и Проводник, как открыть программу обычными правами из процесса с
// правами администратора и значки у часов, оставленные закрытой программой (window-rights.ps1). На macOS и Linux прав
// администратора у окна не бывает (elevationSupported).
//
// Обычные права. Ребёнок процесса с правами администратора получает их же. Поэтому программа запускается с копией
// маркера Проводника, который держит рабочий стол: GetShellWindow → DuplicateTokenEx → CreateProcessWithTokenW — способ
// Microsoft («How do I start a program as the desktop user from an elevated app», Aaron Margosis) на документированных
// функциях. Он сразу говорит, запустилась ли программа. Почему не другие:
// - ShellExecute самого Проводника (пример Microsoft Execute in Explorer) об отказе молчит: проверено на машине GitHub,
//   где Проводник работает администратором, — ни программы, ни ошибки, и человек остался бы без окна;
// - задача с обычными правами — ещё одна запись в Планировщике, которую надо создавать и убирать;
// - урезать свой маркер самим — у него другие права на собственные объекты, движок страниц на такой не рассчитан.
// Нужна служба Windows «Вторичный вход в систему» (Windows запускает её сама); отключена — отказ, и окно откроется с
// правами. Переменные этого процесса программе не достаются: у неё окружение человека, как у запущенной значком.

import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { windowsPowerShellEnv } from "../winps.mjs";
import { windowsProgram } from "./exec-search.mjs";

const SCRIPT = fileURLToPath(new URL("./window-rights.ps1", import.meta.url));
/** При входе в Windows рабочий стол появляется не сразу. */
const DESKTOP_MS = 60_000;
const ANSWER_MS = 30_000;

const ask = (args, run, { env = process.env, timeout = ANSWER_MS } = {}) => run(windowsProgram("powershell.exe"),
  ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", SCRIPT, ...args],
  { windowsHide: true, encoding: "utf8", timeout, stdio: ["ignore", "pipe", "pipe"], env: windowsPowerShellEnv(env) });

/**
 * Уровни целостности: shell — Проводника, processes — Map номер процесса → уровень (8192 — обычный, 12288 —
 * администратор, -1 — не узнать).
 */
export function integrityLevels(pids, { run = execFileSync } = {}) {
  const lines = ask(["-Ids", pids.join(",")], run).trim().split(/\r?\n/).map((line) => line.split(" "));
  return { shell: Number(lines[0][1]), processes: new Map(lines.slice(1).map((line) => line.map(Number))) };
}

/** Убрать у часов значки этих процессов Electron: до их завершения, пока живо окно значка. */
export const dropTrayIcons = (pids, { run = execFileSync } = {}) => { ask(["-Ids", pids.join(","), "-DropIcons"], run); };

/** Слово командной строки: в путях Windows кавычек не бывает, остальное здесь — постоянные параметры. */
function word(text) {
  if (/["\r\n]/.test(text) || text.endsWith("\\")) throw new Error(`not a command line word: ${text}`);
  return `"${text}"`;
}

/** Запустить program обычными правами. Не вышло — исключение с причиной. Ждёт без цикла событий: окна ещё нет. */
export function launchFromDesktop(program, args, { cwd, env = process.env, waitMs = DESKTOP_MS, run = execFileSync } = {}) {
  ask(["-Launch"], run, { timeout: waitMs + ANSWER_MS, env: { ...env, LIVER_LAUNCH_PROGRAM: program, LIVER_LAUNCH_ARGS: args.map(word).join(" "), LIVER_LAUNCH_DIR: cwd, LIVER_LAUNCH_WAIT: String(waitMs) } });
}
