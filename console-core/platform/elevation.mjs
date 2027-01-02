// Права администратора для Liver на Windows (решение владельца 29.12.2026): вся панель —
// программа, сервер, служба и агенты — работает с повышенными правами (высокий уровень
// целостности). Иначе Windows (UIPI) не пускает ввод агентов к «Диспетчеру задач» и окнам
// «от имени администратора».
//
// Как без окна UAC на каждом запуске: задача Планировщика заданий этого человека с
// «Выполнять с наивысшими правами» (RunLevel HighestAvailable, LogonType InteractiveToken —
// окна и значок в трее появляются в его сеансе). Запуск задачи (`schtasks /run`) окна UAC не
// показывает; создать или изменить её — нужны права администратора, один раз.
// Две задачи на одну папку программы: «запуск» (без триггеров, её запускают значок и
// перезапуск) и «вход в систему» (триггер входа, программа только значком в трее), если
// включён автозапуск. Имя — от пути папки программы: у копии в другой папке — свои задачи.
//
// Здесь — только Windows: на macOS и Linux нет UIPI, а работа от root там вредна
// (elevationSupported — false, остальное не зовётся). Решения «перезапускаться ли через
// задачу» — console-core/elevation.mjs.

import { createHash } from "node:crypto";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { windowsProgram } from "./exec-search.mjs"; // и не искать программы в текущей папке

/** Папка задач Liver в Планировщике заданий. */
export const TASK_FOLDER = "\\Liver\\";
/** Аргумент, с которым программу запускает задача: такой запуск не перезапускается снова. */
export const VIA_TASK_ARG = "--liver-via-task";
/** Высокий уровень целостности (S-1-16-12288) и выше — процесс с повышенными правами. */
const HIGH_INTEGRITY = 12288;
/** Код Windows «Операция отменена пользователем» — человек сказал «Нет» в окне UAC. */
export const DECLINED = 1223;

/** Есть ли у этой системы повышение прав для панели. Только Windows. */
export function elevationSupported(platform = process.platform) {
  return platform === "win32";
}

const real = (path) => { try { return realpathSync.native(path); } catch { return resolve(path); } };

/** SID человека: локальная учётная запись или домен (S-1-5-21-…), Microsoft Entra ID (S-1-12-1-…). */
export const USER_SID = /^S-1-(?:5-21|12-1)-[\d-]+$/;

/**
 * Имена задач этой папки программы (desktop/) этого человека: { main, logon }. SID — в хэше:
 * у другого пользователя компьютера с той же папкой — свои задачи.
 */
export function taskNames(appDir, sid) {
  const hash = createHash("sha256").update(`${sid}\0${real(appDir).toLowerCase()}`).digest("hex").slice(0, 10);
  return { main: `${TASK_FOLDER}Liver-${hash}`, logon: `${TASK_FOLDER}Liver-${hash}-logon` };
}

/**
 * Маркер процесса по выводу `whoami /user /groups /fo csv /nh`: { sid, elevated, adminCapable }.
 * Подписи групп — на языке Windows, поэтому только SID: первый — сам пользователь, метка
 * целостности S-1-16-<уровень>, «Администраторы» S-1-5-32-544 (у неповышенного — «только для
 * запрета», но есть: значит, Windows может повысить его по UAC). Не прочли — null.
 */
export function parseToken(text) {
  const sids = String(text ?? "").match(/S-1-[\d-]+/g) ?? [];
  const sid = sids[0];
  if (!sid || !USER_SID.test(sid)) return null;
  const level = sids.map((s) => /^S-1-16-(\d+)$/.exec(s)).find(Boolean);
  if (!level) return null;
  return { sid, elevated: Number(level[1]) >= HIGH_INTEGRITY, adminCapable: sids.includes("S-1-5-32-544") };
}

/** Маркер этого процесса (whoami.exe из System32, ~30 мс) или null — не узнать. */
/** Маркер этого процесса один раз за его жизнь (он не меняется). */
export function ownToken() {
  if (ownToken.value === undefined) ownToken.value = readToken();
  return ownToken.value;
}

export function readToken({ run = execFileSync } = {}) {
  try {
    return parseToken(run(windowsProgram("whoami.exe"), ["/user", "/groups", "/fo", "csv", "/nh"], { encoding: "latin1", windowsHide: true, timeout: 10_000, stdio: ["ignore", "pipe", "ignore"] }));
  } catch { return null; }
}

/**
 * Что задача делает, по её XML из `schtasks /query /xml`: { highest, enabled, viaTask } или
 * null. Только теги и постоянные слова: вывод schtasks идёт в кодовой странице консоли, и
 * путь с кириллицей в нём искажён — путь не сверяется (имя задачи и так от пути папки).
 */
export function parseTask(text) {
  const xml = String(text ?? "");
  if (!/<Task[\s>]/.test(xml)) return null;
  const tag = (name) => new RegExp(`<${name}>\\s*([^<]*?)\\s*</${name}>`).exec(xml)?.[1] ?? null;
  const settings = /<Settings>([\s\S]*?)<\/Settings>/.exec(xml)?.[1] ?? "";
  return {
    highest: tag("RunLevel") === "HighestAvailable",
    enabled: !/<Enabled>\s*false\s*<\/Enabled>/.test(settings),
    viaTask: (tag("Arguments") ?? "").includes(VIA_TASK_ARG),
    userId: tag("UserId"),
  };
}

const SCHTASKS = () => windowsProgram("schtasks.exe");

/**
 * Прежний автозапуск Windows — ярлык «Агенты (фон)» в «Автозагрузке» (install/install.ps1
 * -Autostart, когда задача входа не встала): поднимает сервер и службу без прав администратора.
 */
export function legacyAutostartLink(env = process.env) {
  const roaming = env.APPDATA || join(env.USERPROFILE || homedir(), "AppData", "Roaming");
  return join(roaming, "Microsoft", "Windows", "Start Menu", "Programs", "Startup", "Агенты (фон).lnk");
}

/** Задача по имени: { highest, enabled, viaTask, userId } или null — её нет (или не прочесть). */
export function queryTask(name, { run = spawnSync } = {}) {
  const result = run(SCHTASKS(), ["/query", "/tn", name, "/xml"], { windowsHide: true, timeout: 15_000, encoding: "latin1", stdio: ["ignore", "pipe", "pipe"] });
  return result.status === 0 ? parseTask(result.stdout) : null;
}

/**
 * Метка «программа, запущенная задачей, поднялась» (desktop/main.mjs пишет её первым делом):
 * Планировщик отвечает «запущено» сразу, а процесса может так и не быть (сбой, политика).
 * Во временной папке человека, по имени задачи.
 */
export const startedMarkFile = (name, dir = tmpdir()) => join(dir, `liver-task-${createHash("sha256").update(String(name)).digest("hex").slice(0, 12)}.started`);

export function markStarted(name, { dir = tmpdir(), now = Date.now() } = {}) {
  writeFileSync(startedMarkFile(name, dir), String(now));
}

/** Ждать метку не старше since (синхронно: окно ещё не создано). true — программа задачи поднялась. */
export function waitStarted(name, since, { timeoutMs = 15_000, dir = tmpdir(), now = () => Date.now(), sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) } = {}) {
  const deadline = now() + timeoutMs;
  for (;;) {
    let at = 0;
    try { at = Number(readFileSync(startedMarkFile(name, dir), "utf8")); } catch { /* ещё нет */ }
    if (at >= since) return true;
    if (now() >= deadline) return false;
    sleep(200);
  }
}

/** Запустить задачу (окна UAC нет: права даёт сама задача). true — Планировщик её запустил. */
export function runTask(name, { run = spawnSync } = {}) {
  const result = run(SCHTASKS(), ["/run", "/tn", name], { windowsHide: true, timeout: 15_000, stdio: "ignore" });
  return result.status === 0;
}

/** Запуск без ожидания цикла событий: окно UAC ждёт человека минутами, сервер панели работает. → { status } */
export function spawnAsync(program, args, options) {
  return new Promise((done) => {
    const child = spawn(program, args, { ...options, windowsHide: true });
    const timer = setTimeout(() => { try { child.kill(); } catch { /* уже вышел */ } }, options.timeout ?? 60_000);
    child.once("error", () => { clearTimeout(timer); done({ status: 1 }); });
    child.once("exit", (code) => { clearTimeout(timer); done({ status: code ?? 1 }); });
  });
}

/** План для командной строки: JSON в шестнадцатеричной записи — кавычки и пробелы её не разорвут. */
export const encodePlan = (plan) => Buffer.from(JSON.stringify(plan), "utf8").toString("hex");

/**
 * Привести задачи к нужному виду: create — [{ name, sid, program, highest, logon, enabled, description }], remove —
 * имена. Делает это liver — программа окна (shell/src/platform/tasks.rs): что ещё есть в задаче и что в неё не
 * пустить, решает она. Сначала без прав администратора (задачу без наивысших прав человек создаёт сам); не вышло и
 * elevate — то же одним окном UAC. → { ok, elevated, declined, code }.
 * Окно UAC ждёт человека до пяти минут; ответ позже применится целиком (план — в самой команде),
 * но выключатель панели тогда не записан — «Настройки» покажут, что вышло.
 */
export async function applyTasks({ create = [], remove = [] }, { liver, elevate = false, needsAdmin = false, run = spawnAsync } = {}) {
  const plan = encodePlan({ create, remove });
  const ask = async (mode, timeout) => (await run(liver, [mode, plan], { windowsHide: true, timeout, stdio: "ignore" }))?.status ?? 1;
  if (!needsAdmin) {
    const code = await ask("--tasks", 60_000);
    if (code === 0) return { ok: true, elevated: false, declined: false, code };
    if (!elevate) return { ok: false, elevated: false, declined: false, code };
  }
  const code = await ask("--tasks-as-admin", 5 * 60_000);
  return { ok: code === 0, elevated: true, declined: code === DECLINED, code };
}
