// Запуск процесса, которого потом снимают вместе со всем, что он запустил, — на Windows, macOS и
// Linux (docs/АРХИТЕКТУРА.md, «Снятие дерева процессов»).
//
// claude поднимает MCP-серверы, codex app-server — команды и инструменты. child.kill() на
// Windows — TerminateProcess одного процесса: потомки остаются сиротами, держат рабочую
// папку проекта и каналы и копятся.
//
// Кого снимать, решает принадлежность, а не номера родителей: номер родителя у сироты Windows не
// меняет, и обход по нему снял бы чужую программу, чья запускалка вышла, а номер достался нашему
// процессу (Discord, Slack — Update.exe).
// - Linux и macOS — своя группа процессов, сигнал группе.
// - Windows — своё задание (Job Object): программу запускает обёртка (tree-job-win.cs), child —
//   это обёртка, каналы и код выхода — программы. Потомок в задании остаётся, даже когда его
//   родитель вышел, а чужой туда не попадает. Два вида:
//     bound: true — всё живёт не дольше обёртки: снять её — и система снимает остальное;
//     иначе (под процессом работает агент) — участников спрашивают по имени задания и щадят службы
//     панели, поднятые агентом (reap-targets.mjs).
//   Обёртки нет (tree-job-tool.mjs сказал почему) или она не ответила в срок — запасной путь:
//   снимок процессов со временем запуска (bornUnder в processes.mjs), никогда taskkill /T.
//
// Отдельно от processes.mjs: его грузят прежние версии при обновлении (console-host/runtime.mjs),
// и новых импортов там быть не может.

import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { extname, isAbsolute, join } from "node:path";

import { selectReapTargets } from "../reap-targets.mjs";
import { windowsProgram } from "./exec-search.mjs";
import { pathEnvValue } from "./paths.mjs";
import { parseWindowsSnapshot, takeWindowsSnapshotSync } from "./process-memory.mjs";
import { descendants, indexSnapshot } from "./processes.mjs";
import { treeJobTool } from "./tree-job-tool.mjs";

/** Вопрос обёртке о задании: дольше — запасной путь. */
const ASK_TIMEOUT_MS = 5_000;
/** Сколько раз спросить участников, если щадят службы панели: снимаемый мог успеть запустить ещё. */
const KILL_ROUNDS = 3;
/** Метка процессу, запущенному с bound: всё, что он запустил, снимет система (killBeforeExit). */
const BOUND_ENV = "LIVER_BOUND_JOB";

/** Процессы в обёртке: child → { path — программа обёртки, bound }. */
const wrapped = new WeakMap();

/** Полный путь программы: имя без пути — по PATH (обёртка сама не ищет); не нашлась — null. */
export function programFile(program, env = process.env, exists = existsSync) {
  if (isAbsolute(program)) return exists(program) ? program : null;
  if (/[\\/]/.test(program)) return null;
  const names = extname(program) ? [program] : [`${program}.com`, `${program}.exe`];
  for (const dir of String(pathEnvValue(env, "win32") ?? "").split(";").map((d) => d.trim().replace(/^"(.*)"$/, "$1"))) {
    if (!dir || !isAbsolute(dir)) continue;
    for (const name of names) if (exists(join(dir, name))) return join(dir, name);
  }
  return null;
}

/** Параметры spawn обёртки для этой программы. shell: true — та же строка cmd, что собрал бы Node. */
export function wrappedSpawn(path, file, args, { shell = false, ...options } = {}, bound = false) {
  const verb = bound ? "bound" : "run";
  if (!shell) return { program: path, args: [verb, file, ...args], options };
  // Кавычки расставлены здесь: windowsVerbatimArguments склеивает аргументы как есть.
  return { program: path, args: [verb, `"${file}"`, "/d", "/s", "/c", `"${args.join(" ")}"`], options: { ...options, argv0: `"${path}"`, windowsVerbatimArguments: true } };
}

/**
 * spawn процесса, которого потом снимают killTree. bound: true — всё, что он запустит, не нужно
 * дольше него (модель, подготовка ответа): на Windows оно уйдёт вместе с ним само.
 * panelEnv — окружение самой панели (где её каталог, а в нём обёртка), если оно не process.env;
 * env, как у spawn, — окружение процесса.
 */
export function spawnTree(program, args = [], { bound = false, panelEnv = process.env, ...options } = {}, { platform = process.platform, run = spawn, findTool = (env) => treeJobTool(env).get() } = {}) {
  const base = { ...options, windowsHide: true };
  if (platform !== "win32") return run(program, args, { ...base, windowsHide: true, detached: true });
  const { [BOUND_ENV]: _outer, ...env } = options.env ?? process.env;
  // shell: Node запустил бы cmd со строкой «программа аргументы…» — то же через обёртку.
  const file = base.shell ? windowsProgram("cmd.exe") : programFile(program, env);
  const path = file && findTool(panelEnv);
  if (path) {
    const call = wrappedSpawn(path, file, base.shell ? [program, ...args] : args, { ...base, env: bound ? { ...env, [BOUND_ENV]: "1" } : env }, bound);
    try {
      const child = run(call.program, call.args, { ...call.options, windowsHide: true });
      if (child.pid !== undefined) { wrapped.set(child, { path, bound }); return child; }
      child.on("error", () => { /* обёртка не запустилась — ниже та же программа без неё, её ошибку увидит вызывающий */ });
    } catch { /* то же: ошибку настоящего запуска бросит запуск без обёртки */ }
  }
  return run(program, args, { ...base, env, windowsHide: true });
}

/** Номер обёртки, если процесс запущен через неё (child.pid — её), иначе null: замеры её не считают. */
export const wrapperPid = (child) => (wrapped.has(child) ? child.pid : null);

/** Ответ обёртки или null: не ответила в срок, упала, задания нет. */
function askJob(path, args, run) {
  const out = run(path, args, { encoding: "utf8", windowsHide: true, timeout: ASK_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
  return out.error || out.status !== 0 || String(out.stdout).startsWith("NONE") ? null : String(out.stdout);
}

/** Кого снять по ответу members обёртки pid: { targets, spared } — номера участников; spared — службы панели и всё под ними. */
export function jobTargets(text, pid) {
  const end = text.indexOf("\n");
  const members = new Set(text.slice(0, end).replace(/^JOB ?/, "").trim().split(" ").filter(Boolean).map(Number));
  const { rows } = parseWindowsSnapshot(text.slice(end + 1));
  // Сама программа — корень, как и обёртка: под корнем всё — её, даже если её команда похожа на службу панели.
  const programs = rows.filter((row) => row.ppid === pid && members.has(row.pid)).map((row) => row.pid);
  const { spared } = selectReapTargets(rows, { owned: (row) => members.has(row.pid), roots: [pid, ...programs] });
  const keep = new Set(spared.map((row) => row.pid));
  return { targets: [...members].filter((member) => !keep.has(member)), spared: [...keep] };
}

/** Снять участников задания обёртки pid. false — не вышло, решает запасной путь. */
function stopJob(path, pid, run) {
  try {
    for (let round = 0; round < KILL_ROUNDS; round++) {
      const members = askJob(path, ["members", String(pid)], run);
      // Задания уже нет: снято прошлым кругом, и обёртка вышла вслед за программой.
      if (members === null) return round > 0;
      const { targets, spared } = jobTargets(members, pid);
      if (!spared.length) return askJob(path, ["kill", String(pid), "all"], run) !== null;
      if (!targets.length) return true;
      if (askJob(path, ["kill", String(pid), ...targets.map(String)], run) === null) return round > 0;
    }
    return true;
  } catch { return false; } // непонятный ответ — запасной путь
}

/** Потомки по снимку со временем запуска: сначала глубокие. Снимка нет — никого. */
function killDescendants(pid, snapshot, kill) {
  let rows = [];
  try { rows = snapshot(); } catch { /* без снимка — только сам процесс */ }
  for (const row of [...descendants(indexSnapshot(rows), pid)].reverse()) { try { kill(row.pid); } catch { /* уже вышел */ } }
}

/** Снять процесс, запущенный spawnTree, и всё, что он запустил. Процесс не запустился (нет pid) — ничего. */
export function killTree(child, { platform = process.platform, snapshot = takeWindowsSnapshotSync, kill = (pid) => process.kill(pid), run = spawnSync, job = wrapped.get(child) } = {}) {
  if (!child?.pid) return;   // kill(-0) снял бы группу самого вызывающего
  if (platform !== "win32") {
    try { process.kill(-child.pid, "SIGKILL"); } catch { try { child.kill("SIGKILL"); } catch { /* уже нет */ } }
    return;
  }
  // Уже вышел: номер мог достаться чужому процессу.
  if ((child.exitCode ?? null) !== null || (child.signalCode ?? null) !== null) return;
  if (!job || (!job.bound && !stopJob(job.path, child.pid, run))) killDescendants(child.pid, snapshot, kill);
  try { kill(child.pid); } catch { /* уже вышел */ }
}

/**
 * Снять дочерний процесс перед своим выходом. Себя запустили с bound: true — всё, что останется от
 * детей, снимет система вместе с нами, и снимать дерево самому незачем.
 */
export function killBeforeExit(child, { env = process.env } = {}) {
  if (!env[BOUND_ENV]) { killTree(child); return; }
  try { child.kill(); } catch { /* уже вышел */ }
}
