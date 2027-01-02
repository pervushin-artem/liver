// Права администратора для панели на Windows: решения и действия над задачами
// Планировщика заданий (как устроены задачи — console-core/platform/elevation.mjs).
//
// Выключатель — runAsAdmin в settings.json (по умолчанию включён). Кто запускает панель
// (окно Liver, open.mjs, перезапуск web-panel/restart.mjs), спрашивает launchDecision:
// - включено, процесс без повышенных прав, Windows может их дать (учётная запись в группе
//   «Администраторы»), задача есть и даёт наивысшие права — запуститься через задачу;
// - выключено, а процесс с повышенными правами и задача их уже не даёт — тоже через задачу;
// - иначе — работать как есть. Задачи нет или она не наша — как есть, без прав: страница
//   «Настроек» скажет это и даст кнопку «Включить права администратора» (elevationState).
// Запуск, который сделала сама задача (VIA_TASK_ARG), через задачу не перезапускается никогда:
// у обычного пользователя «наивысшие права» — обычные, и иначе вышел бы круг.
// Ни один сбой проверки не мешает запуску: не узнали — работаем как есть.
//
// LIVER_ELEVATION=off (в переданном окружении или у самого процесса) — всего этого нет, как
// не на Windows: ни запуска через задачу, ни правки задач (песочница тестов,
// tests/helpers/sandbox.mjs: тесты не трогают задачи этой машины).

import { existsSync, rmSync } from "node:fs";

import { readRunAsAdmin, writeRunAsAdmin } from "./i18n.mjs";
import { VIA_TASK_ARG, applyTasks, elevationSupported, legacyAutostartLink, markStarted, ownToken, queryTask, runTask, taskNames, waitStarted } from "./platform/elevation.mjs";
import { taskProgram } from "./task-program.mjs";

export { VIA_TASK_ARG, elevationSupported, runTask };

/** applyTasks с программой, которая это делает; нет её — { ok: false, reason, detail }. */
async function changeTasks(plan, options) {
  const { program, ...missing } = await taskProgram();
  return program ? applyTasks(plan, { ...options, liver: program }) : { ok: false, declined: false, ...missing };
}

const REAL = {
  readToken: ownToken, queryTask, runTask, applyTasks: changeTasks, waitStarted,
  legacyLink: (env) => (existsSync(legacyAutostartLink(env)) ? legacyAutostartLink(env) : null), removeFile: (path) => rmSync(path, { force: true }),
};

const offIn = (env) => String(env?.LIVER_ELEVATION ?? "").trim().toLowerCase() === "off";
/** Права администратора выключены окружением (тесты). */
export const elevationOff = (env = process.env) => offIn(env) || offIn(process.env);
/** Есть ли права администратора для панели здесь: Windows и не выключены окружением. */
const available = (env, platform) => elevationSupported(platform) && !elevationOff(env);
// Подменённые пути данных задача не унесёт: она запускает программу с окружением входа
// человека, и та встала бы на другие данные. С ними (окружение этого процесса) — только как есть.
const PATH_OVERRIDES = ["AGENT_CONSOLE_HOME", "AGENT_CONSOLE_CLAUDE_CHANNELS", "AGENT_CONSOLE_CODEX_CHANNELS", "AGENT_CONSOLE_SECRETARY_HOME"];
const overridden = (env) => PATH_OVERRIDES.some((name) => String(env?.[name] ?? "").trim());

/**
 * Запуститься через задачу («task») или как есть («stay»). wanted — выключатель; token —
 * { sid, elevated, adminCapable } этого процесса или null; task — { highest, enabled,
 * viaTask, userId } или null (нет); viaTask — этот запуск сделала задача.
 */
export function launchDecision({ wanted, token, task, viaTask = false }) {
  if (viaTask || !token || !ours(task, token)) return "stay";
  if (wanted && !token.elevated && token.adminCapable && task.highest) return "task";
  if (!wanted && token.elevated && !task.highest) return "task";
  return "stay";
}

/** Задача наша: включена, с нашим аргументом и этого человека. */
const ours = (task, token) => Boolean(task && task.enabled && task.viaTask && token && task.userId === token.sid);

/**
 * Что сказать в «Настройках»: unsupported (не Windows), on, off, no_admin (учётная запись не
 * администратор — права дать нельзя), missing (задачи нет или она без наивысших прав — кнопка
 * «Включить права администратора»), restart (задача есть, а панель запущена без неё — та же
 * кнопка перезапускает), off_pending (выключено, а панель ещё с правами), unknown.
 */
export function elevationState({ supported, wanted, token, task }) {
  if (!supported) return "unsupported";
  if (!token) return "unknown";
  if (!wanted) return token.elevated ? "off_pending" : "off";
  if (token.elevated) return "on";
  if (!token.adminCapable) return "no_admin";
  if (!ours(task, token) || !task.highest) return "missing";
  return "restart";
}

/** Всё, что нужно решениям, одним разом. appDir — папка desktop/. */
export function elevationFacts({ appDir, env = process.env, platform = process.platform, deps = REAL }) {
  const supported = available(env, platform);
  const token = supported ? deps.readToken() : null;
  if (!supported || !token) return { supported, wanted: supported && readRunAsAdmin(env), token: null, task: null, logon: null, names: null };
  const names = taskNames(appDir, token.sid);
  return { supported, wanted: readRunAsAdmin(env), token, task: deps.queryTask(names.main), logon: deps.queryTask(names.logon), names };
}

/**
 * Имя задачи, через которую надо запуститься, или null — запускаться как есть. hidden —
 * запуск только значком (автозапуск): через задачу входа, а без неё — как есть (задача
 * «запуск» открыла бы окно).
 */
export function relaunchTarget({ appDir, env = process.env, callerEnv = process.env, platform = process.platform, viaTask = false, hidden = false, deps = REAL }) {
  if (viaTask || !available(env, platform) || overridden(callerEnv)) return null;
  const facts = elevationFacts({ appDir, env, platform, deps });
  const task = hidden ? facts.logon : facts.task;
  return launchDecision({ wanted: facts.wanted, token: facts.token, task, viaTask }) === "task" ? (hidden ? facts.names.logon : facts.names.main) : null;
}

/**
 * Запуститься через задачу, если так решено. true — программа задачи поднялась (её метка
 * пришла), этот процесс должен выйти; false — работать как есть: задачи не надо, она не
 * запустилась, её программа не поднялась за waitMs или любой сбой. log — строка о сбое.
 */
export function relaunchThroughTask({ log = () => {}, deps = REAL, waitMs = 15_000, ...options }) {
  try {
    const name = relaunchTarget({ ...options, deps });
    if (!name) return false;
    const since = Date.now();
    if (!deps.runTask(name)) { log(`elevation: task ${name} did not start, running without it`); return false; }
    if (deps.waitStarted(name, since, { timeoutMs: waitMs })) return true;
    log(`elevation: the program of task ${name} did not start in ${Math.round(waitMs / 1000)} s, running without it`);
  } catch (error) {
    log(`elevation: ${error?.message ?? error}`);
  }
  return false;
}

/**
 * Программа, запущенная задачей, — первым делом: «поднялась» (её ждёт relaunchThroughTask).
 * Имя задачи — по её аргументам: --hidden — задача входа.
 */
export function noteStartedByTask({ appDir, hidden = false, env = process.env, platform = process.platform }) {
  try {
    if (!available(env, platform)) return;
    const token = ownToken();
    if (!token) return;
    const names = taskNames(appDir, token.sid);
    markStarted(hidden ? names.logon : names.main);
  } catch { /* метки нет — запускавший подождёт и сам станет программой: окно будет, пусть и без прав */ }
}

/**
 * Задачи для нужного вида: «запуск» всегда, «вход в систему» — если включён автозапуск
 * (иначе она удаляется). highest — с наивысшими правами.
 */
export function tasksPlan({ names, sid, program, highest, autostart, describe = (kind) => `Liver (${kind})` }) {
  const task = (kind) => ({ name: names[kind], sid, program, highest, logon: kind === "logon", enabled: true, description: describe(kind) });
  const create = [task("main"), ...(autostart ? [task("logon")] : [])];
  return { create, remove: autostart ? [] : [names.logon] };
}

/** Почему не вышло: «Нет» человека, нет программы, которая меняет задачи (task-program.mjs), или её отказ. */
const refusal = ({ declined, code, reason, detail }) => ({ ok: false, declined, code, reason: declined ? "declined" : reason ?? "failed", ...(detail ? { detail } : {}) });

/** Задачи уже такие, как нужно: менять нечего (и окна UAC не нужно). */
const alreadyAs = ({ main, logon, token, highest, autostart }) => ours(main, token) && main.highest === highest
  && (autostart ? ours(logon, token) && logon.highest === highest : !logon);

/**
 * Включить или выключить права администратора: задачи (одно окно UAC, если нужно) и
 * выключатель. autostart — null: оставить как есть (задача входа или прежний ярлык
 * «Автозагрузки» уже есть — да; ярлык после успеха убирается: он поднял бы панель без прав).
 * Задачи уже такие — их не трогать; выключить, когда задач нет, — только выключатель.
 * → { ok, declined, code, reason, detail }; выключатель меняется, только если задачи встали.
 * program — electron.exe; appDir — папка desktop/.
 */
export async function setElevation(on, { appDir, program, env = process.env, platform = process.platform, autostart = null, describe, deps = REAL }) {
  if (!available(env, platform)) return { ok: false, reason: "unsupported" };
  const token = deps.readToken();
  if (!token) return { ok: false, reason: "unknown" };
  if (on && !token.adminCapable) return { ok: false, reason: "no_admin" };
  const names = taskNames(appDir, token.sid);
  const main = deps.queryTask(names.main);
  const logonTask = deps.queryTask(names.logon);
  const legacy = deps.legacyLink(env);
  const logon = autostart ?? Boolean(logonTask || legacy);
  const nothing = !on && !main && !logonTask && autostart === null;
  if (!nothing && !alreadyAs({ main, logon: logonTask, token, highest: on, autostart: logon })) {
    const plan = tasksPlan({ names, sid: token.sid, program, highest: on, autostart: logon, describe });
    // Наивысшие права без повышенного процесса не дать: сразу окно UAC. Снять их — сначала
    // без него (вдруг Windows разрешит), не вышло — то же окно.
    const result = await deps.applyTasks(plan, { elevate: token.adminCapable, needsAdmin: on && !token.elevated });
    if (!result.ok) return refusal(result);
    if (legacy && logon) deps.removeFile(legacy);
  }
  writeRunAsAdmin(env, on);
  return { ok: true, code: 0 };
}

/**
 * Автозапуск при входе в Windows — задача входа (с правами по выключателю). → тот же ответ,
 * что setElevation. Не встала — вызывающий оставляет прежний ярлык автозагрузки.
 */
export async function setAutostartTask(on, { appDir, program, env = process.env, platform = process.platform, describe, deps = REAL }) {
  if (!available(env, platform)) return { ok: false, reason: "unsupported" };
  const token = deps.readToken();
  if (!token) return { ok: false, reason: "unknown" };
  const wanted = readRunAsAdmin(env) && token.adminCapable;
  const names = taskNames(appDir, token.sid);
  if (alreadyAs({ main: deps.queryTask(names.main), logon: deps.queryTask(names.logon), token, highest: wanted, autostart: on })) return { ok: true, code: 0 };
  const plan = tasksPlan({ names, sid: token.sid, program, highest: wanted, autostart: on, describe });
  const result = await deps.applyTasks(plan, { elevate: token.adminCapable, needsAdmin: wanted && !token.elevated });
  return result.ok ? { ok: true, code: 0 } : refusal(result);
}

/** Убрать задачи этой папки этого человека (удаление Liver). */
export async function removeTasks({ appDir, env = process.env, platform = process.platform, deps = REAL }) {
  if (!available(env, platform)) return { ok: true };
  const token = deps.readToken();
  if (!token) return { ok: false, reason: "unknown" };
  const names = taskNames(appDir, token.sid);
  if (!deps.queryTask(names.main) && !deps.queryTask(names.logon)) return { ok: true };
  const result = await deps.applyTasks({ create: [], remove: [names.main, names.logon] }, { elevate: token.adminCapable, needsAdmin: false });
  return result?.ok === false ? refusal(result) : { ok: true };
}

/** Этот процесс — с правами администратора (Windows; иначе false). */
export const processElevated = ({ env = process.env, platform = process.platform } = {}) => available(env, platform) && ownToken()?.elevated === true;
