// Права администратора для Liver на Windows: вся панель —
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
import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { windowsProgram } from "./exec-search.mjs"; // и не искать программы в текущей папке

/** Папка задач Liver в Планировщике заданий. */
export const TASK_FOLDER = "\\Liver\\";
/** Аргумент, с которым программу запускает задача: такой запуск не перезапускается снова. */
export const VIA_TASK_ARG = "--liver-via-task";
/** Высокий уровень целостности (S-1-16-12288) и выше — процесс с повышенными правами. */
const HIGH_INTEGRITY = 12288;
/** Код Windows «Операция отменена пользователем» — человек сказал «Нет» в окне UAC. */
export const DECLINED = 1223;
/** Liver.exe не приняла план (shell/src/platform/tasks.rs). */
const BAD_PLAN = 2;
/**
 * Не разрешила система: нет прав; политика; защита приложений; антивирус; политика UAC «повышать только подписанные
 * программы» (ValidateAdminCodeSignatures=1) — Windows отвечает на неё кодом 0x8007202B (ERROR_DS_REFERRAL); в
 * документации этого нет, проверено на машине с этой политикой.
 */
const FORBIDDEN = new Set([0x80070005, 0x800704ec, 0x800711c7, 0x800700e1, 0x8007202b]);
/** Код выхода Liver.exe — словом для людей: server.elevation.* словаря. Код Windows (HRESULT) — с единицы в старшем бите. */
const reasonOf = (code) => (code === DECLINED ? "declined" : code === BAD_PLAN ? "plan" : FORBIDDEN.has(code) ? "policy" : code >>> 28 === 8 ? "scheduler" : "failed");
const codeText = (code) => (code > 0xffff ? `0x${code.toString(16).toUpperCase()}` : String(code));

/** Есть ли у этой системы повышение прав для панели. Только Windows. */
export function elevationSupported(platform = process.platform) {
  return platform === "win32";
}

const real = (path) => { try { return realpathSync.native(path); } catch { return resolve(path); } };

/** SID человека: локальная учётная запись или домен (S-1-5-21-…), Microsoft Entra ID (S-1-12-1-…). */
const USER_SID = /^S-1-(?:5-21|12-1)-[\d-]+$/;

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

/** Маркер этого процесса один раз за его жизнь (он не меняется). */
export function ownToken() {
  if (ownToken.value === undefined) ownToken.value = readToken();
  return ownToken.value;
}

/** То же, не останавливая цикл событий: для сервера. */
export async function ownTokenSoon() {
  if (ownToken.value === undefined) {
    const token = parseToken(await outputOf(windowsProgram("whoami.exe"), WHOAMI_ARGS, { timeout: 10_000 }));
    ownToken.value ??= token;
  }
  return ownToken.value;
}

const WHOAMI_ARGS = ["/user", "/groups", "/fo", "csv", "/nh"];
/** Вывод программы или "": не запустилась, не успела, ответила ошибкой. */
const outputOf = (program, args, { timeout }) => new Promise((done) => {
  execFile(program, args, { windowsHide: true, timeout, encoding: "latin1" }, (error, stdout) => done(error ? "" : stdout));
});

/** Маркер этого процесса (whoami.exe из System32, ~30 мс) или null — не узнать. */
export function readToken({ run = execFileSync } = {}) {
  try {
    return parseToken(run(windowsProgram("whoami.exe"), WHOAMI_ARGS, { encoding: "latin1", windowsHide: true, timeout: 10_000, stdio: ["ignore", "pipe", "ignore"] }));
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

const taskQuery = (name) => ["/query", "/tn", name, "/xml"];
/** queryTask, не останавливая цикл событий: для сервера. */
export const readTask = async (name) => parseTask(await outputOf(SCHTASKS(), taskQuery(name), { timeout: 15_000 }));

/** Задача по имени: { highest, enabled, viaTask, userId } или null — её нет (или не прочесть). */
export function queryTask(name, { run = spawnSync } = {}) {
  const result = run(SCHTASKS(), taskQuery(name), { windowsHide: true, timeout: 15_000, encoding: "latin1", stdio: ["ignore", "pipe", "pipe"] });
  return result.status === 0 ? parseTask(result.stdout) : null;
}

/**
 * Точно ли задачи нет. Код 1 у schtasks — и «нет», и «не прочесть»; с /hresult он отвечает кодом Windows, но о
 * папке задач, закрытой от этого человека, тоже говорит «нет пути». Поэтому «нет» должен сказать и файл задачи:
 * чужой и закрытый отвечает отказом в доступе.
 */
export function taskAbsent(name, { run = spawnSync, stat = statSync } = {}) {
  const { status } = run(SCHTASKS(), ["/query", "/tn", name, "/hresult"], { windowsHide: true, timeout: 15_000, stdio: "ignore" });
  if (status === null || ![0x80070002, 0x80070003].includes(status >>> 0)) return false;
  try { stat(join(dirname(SCHTASKS()), "Tasks", name)); return false; } catch (error) { return error.code === "ENOENT"; }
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

/** Запуск без ожидания цикла событий: окно UAC ждёт человека минутами, сервер панели работает. → { status, stderr } */
export function spawnAsync(program, args, { timeout }) {
  return new Promise((done) => {
    let stderr = "";
    let child;
    // Часть отказов Windows (файл — не программа) Node бросает сразу, а не событием.
    try { child = spawn(program, args, { windowsHide: true, timeout, stdio: ["ignore", "ignore", "pipe"] }); } catch (error) { done({ status: 1, stderr: error.message }); return; }
    child.stderr?.setEncoding("utf8").on("data", (text) => { stderr = (stderr + text).slice(-2000); });
    child.once("error", (error) => done({ status: 1, stderr: error.message }));
    child.once("close", (code) => done({ status: code ?? 1, stderr }));
  });
}

/** Удалить задачу самой Windows, без окна UAC: для удаления Liver, когда его программы уже нет. */
export function deleteTask(name, { run = spawnSync } = {}) {
  run(SCHTASKS(), ["/delete", "/tn", name, "/f"], { windowsHide: true, timeout: 15_000, stdio: "ignore" });
}

/** План для командной строки: JSON в шестнадцатеричной записи — кавычки и пробелы её не разорвут. */
export const encodePlan = (plan) => Buffer.from(JSON.stringify(plan), "utf8").toString("hex");

/**
 * Привести задачи к нужному виду: create — [{ name, sid, program, highest, logon, enabled, description }], remove —
 * имена. Делает это liver — программа окна (shell/src/platform/tasks.rs): что ещё есть в задаче и что в неё не
 * пустить, решает она. Сначала без прав администратора (задачу без наивысших прав человек создаёт сам); не вышло и
 * elevate — то же одним окном UAC (перед ним — onStep). → { ok: true } или { ok: false, reason, code, detail }: слово
 * словаря, код и что сказала программа — для журнала.
 * Ответ человека в окне UAC ждут без срока: снятая программа окна не закрыла бы, и «Да» изменило бы задачи без Liver.
 */
export async function applyTasks({ create = [], remove = [] }, { liver, elevate = false, needsAdmin = false, onStep = () => {}, ask = spawnAsync } = {}) {
  const plan = encodePlan({ create, remove });
  const change = async (mode, timeout) => {
    const { status, stderr } = await ask(liver, [mode, plan], { timeout });
    return status === 0 ? { ok: true } : { ok: false, reason: reasonOf(status), code: codeText(status), detail: String(stderr ?? "").trim() };
  };
  if (!needsAdmin) {
    const result = await change("--tasks", 60_000);
    if (result.ok || !elevate) return result;
  }
  onStep("answer");
  return change("--tasks-as-admin", 0);
}
