// Права администратора для панели на Windows: решения и действия над задачами
// Планировщика заданий (как устроены задачи — console-core/platform/elevation.mjs).
//
// Права — у сервера панели, службы и агентов; окно всегда с обычными (desktop/rights.mjs, startRole).
// Выключатель — runAsAdmin в settings.json (по умолчанию включён). Кто поднимает сервер или службу
// (openPanel в web-panel/open-panel.mjs), спрашивает launchDecision:
// - включено, процесс без повышенных прав, Windows может их дать (учётная запись в группе
//   «Администраторы»), задача есть и даёт наивысшие права — поднимет задача;
// - выключено, а процесс с повышенными правами и задача их уже не даёт — тоже задача;
// - иначе — поднять самому. Задачи нет или она не наша — самому, без прав: страница
//   «Настроек» скажет это и даст кнопку «Включить права администратора» (elevationState).
// Запуск, который сделала сама задача (VIA_TASK_ARG), в задачу не уходит никогда: у обычного
// пользователя «наивысшие права» — обычные, и иначе вышел бы круг.
// Ни один сбой проверки не мешает запуску: не узнали — поднимаем сами.
//
// LIVER_ELEVATION=off (в переданном окружении или у самого процесса) — всего этого нет, как
// не на Windows: ни запуска через задачу, ни правки задач (песочница тестов,
// tests/helpers/sandbox.mjs: тесты не трогают задачи этой машины).

import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";

import { readJsonOrDefault, writeFileAtomic } from "./fsutil.mjs";
import { readRunAsAdmin, writeRunAsAdmin } from "./i18n.mjs";
import { consoleHome } from "./paths.mjs";
import { VIA_TASK_ARG, applyTasks, deleteTask, elevationSupported, legacyAutostartLink, ownToken, queryTask, runTask, taskAbsent, taskNames, uacOn } from "./platform/elevation.mjs";
import { taskProgram } from "./task-program.mjs";
import { placedTaskProgram } from "./window-shell.mjs";

export { VIA_TASK_ARG, elevationSupported };
/** С ним Liver уже открыт обычными правами (desktop/rights.mjs): второй раз их не добиваются. */
export const PLAIN_ARG = "--liver-plain";

/** applyTasks с программой, которая это делает; нет её — { ok: false, reason, detail }. */
async function changeTasks(plan, options) {
  const { program, ...missing } = await taskProgram({ onWait: () => options.onStep?.("program") });
  return program ? applyTasks(plan, { ...options, liver: program }) : { ok: false, ...missing };
}

/** Убрать задачи при удалении Liver: программой любого поставленного номера, ничего не скачивая. */
async function dropTasks(names, { elevate }) {
  const program = placedTaskProgram({ any: true });
  if (program) await applyTasks({ remove: names }, { liver: program, elevate });
}

const REAL = {
  readToken: ownToken, queryTask, taskAbsent, runTask, applyTasks: changeTasks, dropTasks, deleteTask, uacOn,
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
export const overridden = (env) => PATH_OVERRIDES.some((name) => String(env?.[name] ?? "").trim());

/**
 * Что делать этой копии программы Liver (desktop/rights.mjs): "server" — поднять сервер и службу и выйти: её
 * запустила задача «запуск»; "plain" — открыть Liver обычными правами: у этой копии они администратора, а у
 * человека есть и обычные; "window" — открывать окно. args — параметры запуска.
 */
export function startRole({ args, env = process.env, platform = process.platform, deps = REAL }) {
  if (!available(env, platform)) return "window";
  if (args.includes(VIA_TASK_ARG) && !args.includes("--hidden")) return "server";
  if (args.includes(PLAIN_ARG) || overridden(env)) return "window";
  return deps.readToken()?.elevated && deps.uacOn() ? "plain" : "window";
}

/**
 * Поднять через задачу («task») или самому («stay»). wanted — выключатель; token —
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

// О чём спросили человека в окне UAC: { name — задача этой копии (настройки у копий могут быть общие), on, autostart }.
// Он может ответить, когда панели, которая спрашивала, уже нет (перезапуск, сбой): задачи изменятся без неё, а
// выключатель приведёт к ним следующий, кто их прочтёт.
const askedFile = (env) => join(consoleHome(env), "runtime", "elevation-asked.json");

/** Задачи встали: записать выключатель. Прежний ярлык автозагрузки поднял бы панель без прав — убрать. */
function settle(on, { env, autostart, deps }) {
  const legacy = autostart && deps.legacyLink(env);
  if (legacy) deps.removeFile(legacy);
  writeRunAsAdmin(env, on);
  rmSync(askedFile(env), { force: true });
}

/** Всё, что нужно решениям, одним разом. appDir — папка desktop/. */
export function elevationFacts({ appDir, env = process.env, platform = process.platform, deps = REAL }) {
  const supported = available(env, platform);
  const token = supported ? deps.readToken() : null;
  if (!supported || !token) return { supported, wanted: supported && readRunAsAdmin(env), token: null, task: null, logon: null, names: null };
  const names = taskNames(appDir, token.sid);
  const [task, logon] = [deps.queryTask(names.main), deps.queryTask(names.logon)];
  const asked = readJsonOrDefault(askedFile(env), null);
  if (asked?.name === names.main && alreadyAs({ main: task, logon, token, highest: asked.on, autostart: asked.autostart })) settle(asked.on, { env, autostart: asked.autostart, deps });
  return { supported, wanted: readRunAsAdmin(env), token, task, logon, names };
}

/** Имя задачи, которой поднимать сервер и службу, или null — поднимать самому. */
export function relaunchTarget({ appDir, env = process.env, callerEnv = process.env, platform = process.platform, viaTask = false, deps = REAL }) {
  if (viaTask || !available(env, platform) || overridden(callerEnv)) return null;
  const { wanted, token, task, names } = elevationFacts({ appDir, env, platform, deps });
  return launchDecision({ wanted, token, task, viaTask }) === "task" ? names.main : null;
}

/**
 * Поднять сервер и службу задачей, если так решено. true — Планировщик её запустил: ждать, пока они ответят;
 * false — поднимать самому: задачи не надо или она не запустилась. log — строка о сбое.
 */
export function startThroughTask({ log = () => {}, deps = REAL, ...options }) {
  try {
    const name = relaunchTarget({ ...options, deps });
    if (!name) return false;
    if (deps.runTask(name)) return true;
    log(`elevation: task ${name} did not start, going on without it`);
  } catch (error) {
    log(`elevation: ${error?.message ?? error}`);
  }
  return false;
}

/**
 * Задачи для нужного вида: «запуск» всегда, «вход в систему» — если включён автозапуск
 * (иначе она удаляется). highest — с наивысшими правами; они только у «запуска»: «вход» открывает окно.
 */
export function tasksPlan({ names, sid, program, highest, autostart, describe = (kind) => `Liver (${kind})` }) {
  const task = (kind) => ({ name: names[kind], sid, program, highest: highest && kind === "main", logon: kind === "logon", enabled: true, description: describe(kind) });
  const create = [task("main"), ...(autostart ? [task("logon")] : [])];
  return { create, remove: autostart ? [] : [names.logon] };
}

/** Отказ словами для человека; t — переводчик. */
export const refusalText = (t, { reason, code = "", detail = "", tasks = "" }) => t(`server.elevation.${reason ?? "failed"}`, { code, detail, tasks });

/**
 * Задача уже такая, как нужно. «Вход» с правами при включённом выключателе (так её создавал код до нынешнего) менять
 * незачем: окно и она откроет с обычными (startRole), а ради замены Windows спросила бы человека.
 */
const mainAs = (task, token, highest) => ours(task, token) && task.highest === highest;
const logonAs = (task, token, highest) => ours(task, token) && (highest || !task.highest);
/** Задачи уже такие, как нужно: менять нечего (и окна UAC не нужно). */
const alreadyAs = ({ main, logon, token, highest, autostart }) => mainAs(main, token, highest) && (autostart ? logonAs(logon, token, highest) : !logon);

/** Из плана — только то, что ещё не так: из-за готовой задачи с правами Windows не спросит. */
function missing(plan, { main, logon, token, highest }) {
  const create = plan.create.filter((task) => !(task.logon ? logonAs(logon, token, highest) : mainAs(main, token, highest)));
  return { plan: { ...plan, create }, needsAdmin: !token.elevated && create.some((task) => task.highest) };
}

/**
 * Включить или выключить права администратора: задачи (одно окно UAC, если нужно) и
 * выключатель. autostart — null: оставить как есть (задача входа или прежний ярлык
 * «Автозагрузки» уже есть — да; ярлык после успеха убирается: он поднял бы панель без прав).
 * Задачи уже такие — их не трогать; выключить, когда задач нет, — только выключатель.
 * → { ok: true } или { ok: false, reason, code, detail } (applyTasks, task-program.mjs); выключатель меняется, только
 * если задачи встали. onStep — чего ждём: "program" — программа ставится, "answer" — человек отвечает в окне UAC.
 * program — electron.exe; appDir — папка desktop/.
 */
export async function setElevation(on, { appDir, program, env = process.env, platform = process.platform, autostart = null, describe, onStep, deps = REAL }) {
  if (!available(env, platform)) return { ok: false, reason: "unsupported" };
  const token = deps.readToken();
  if (!token) return { ok: false, reason: "unknown" };
  if (on && !token.adminCapable) return { ok: false, reason: "no_admin" };
  const names = taskNames(appDir, token.sid);
  const main = deps.queryTask(names.main);
  const logonTask = deps.queryTask(names.logon);
  const logon = autostart ?? Boolean(logonTask || deps.legacyLink(env));
  const nothing = !on && !main && !logonTask && autostart === null;
  const changes = !nothing && !alreadyAs({ main, logon: logonTask, token, highest: on, autostart: logon });
  if (changes) {
    const { plan, needsAdmin } = missing(tasksPlan({ names, sid: token.sid, program, highest: on, autostart: logon, describe }), { main, logon: logonTask, token, highest: on });
    // Наивысшие права без повышенного процесса не дать: сразу окно UAC. Снять их — сначала
    // без него (вдруг Windows разрешит), не вышло — то же окно.
    writeFileAtomic(askedFile(env), JSON.stringify({ name: names.main, on, autostart: logon }));
    const result = await deps.applyTasks(plan, { elevate: token.adminCapable, needsAdmin, ...(onStep ? { onStep } : {}) });
    // Программа могла ответить отказом, а Планировщик — всё же сделать (не дождалась его): судят по задачам.
    const applied = result.ok || (result.reason !== "declined" && alreadyAs({ main: deps.queryTask(names.main), logon: deps.queryTask(names.logon), token, highest: on, autostart: logon }));
    if (!applied) { rmSync(askedFile(env), { force: true }); return result; }
  }
  settle(on, { env, autostart: changes && logon, deps });
  return { ok: true };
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
  const now = { main: deps.queryTask(names.main), logon: deps.queryTask(names.logon), token, highest: wanted };
  if (alreadyAs({ ...now, autostart: on })) return { ok: true };
  const { plan, needsAdmin } = missing(tasksPlan({ names, sid: token.sid, program, highest: wanted, autostart: on, describe }), now);
  return deps.applyTasks(plan, { elevate: token.adminCapable, needsAdmin });
}

/**
 * Убрать задачи этой папки этого человека (удаление Liver). Задача с наивысшими правами без Liver опасна: папка её
 * программы открыта человеку на запись. Поэтому нет программы окна — удаляет сама Windows, а осталась — { ok: false,
 * reason: "left", tasks }: убрать её сможет только человек. Прочесть не дали — "left_unread", чья она, не узнать —
 * "left_unknown": молчать об этом нельзя.
 */
export async function removeTasks({ appDir, env = process.env, platform = process.platform, deps = REAL }) {
  if (!available(env, platform)) return { ok: true };
  const token = deps.readToken();
  if (!token) return { ok: false, reason: "left_unknown" };
  const names = taskNames(appDir, token.sid);
  rmSync(askedFile(env), { force: true });
  const left = () => [names.main, names.logon].filter((name) => deps.queryTask(name) || !deps.taskAbsent(name));
  let tasks = left();
  let detail = "";
  if (tasks.length) {
    try { await deps.dropTasks(tasks, { elevate: token.adminCapable }); } catch (error) { detail = error.message; } // дальше — сама Windows
    tasks = left();
  }
  if (tasks.length) {
    for (const name of tasks) deps.deleteTask(name);
    tasks = left();
  }
  if (!tasks.length) return { ok: true };
  return { ok: false, reason: tasks.some((name) => deps.queryTask(name)) ? "left" : "left_unread", tasks: tasks.join(", "), detail };
}

/** Этот процесс — с правами администратора (Windows; иначе false). */
export const processElevated = ({ env = process.env, platform = process.platform } = {}) => available(env, platform) && ownToken()?.elevated === true;
