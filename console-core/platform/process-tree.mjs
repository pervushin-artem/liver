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
//     панели, поднятые агентом, и других агентов под ними (reap-targets.mjs).
//   Обёртку готовят заранее (prepareTree). Её ещё или вовсе нет, она не ответила в срок — запасной
//   путь: снимок процессов со временем запуска (bornUnder в processes.mjs), никогда taskkill /T;
//   причина — в журнале службы.
//
// Отдельно от processes.mjs: его грузят прежние версии при обновлении (console-host/runtime.mjs),
// и новых импортов там быть не может.

import { spawn, spawnSync } from "node:child_process";
import { statSync } from "node:fs";
import { win32 } from "node:path";

import { parseNestedJobs, selectReapTargets } from "../reap-targets.mjs";
import { windowsProgram } from "./exec-search.mjs";
import { pathDirs } from "./paths.mjs";
import { parseWindowsSnapshot, takeWindowsSnapshotSync } from "./process-memory.mjs";
import { descendants, indexSnapshot } from "./processes.mjs";
import { treeJobTool } from "./tree-job-tool.mjs";

/** Все вопросы обёртке за одну остановку: дольше — запасной путь. */
export const STOP_TIMEOUT_MS = 5_000;
/** Снимок запасного пути: дольше — снимается только сам процесс. Меньше трёх пульсов демона моделей. */
const SNAPSHOT_TIMEOUT_MS = 10_000;
/** Сколько ждать обёртку перед запуском (prepareTree): дольше — без неё. */
const PREPARE_WAIT_MS = 10_000;
/** Сколько раз спросить участников, если кого-то щадят: снимаемый мог успеть запустить ещё. */
const KILL_ROUNDS = 3;
/** Метка процессу, запущенному с bound: всё, что он запустил, снимет система (killBeforeExit). */
const BOUND_ENV = "LIVER_BOUND_JOB";

/** Запущенное spawnTree на Windows: child → { path — программа обёртки или null, bound, report — в журнал }. */
const trees = new WeakMap();

/**
 * Подготовить обёртку заранее (Windows): служба зовёт при старте, а перед долгоживущим процессом —
 * ждёт. Не блокирует и не отклоняется; не готова за waitMs — процесс запустится без неё. log — журнал
 * службы, log(строка), для неполадок обёртки. signal — запуск отменён: не ждать. panelEnv — как у spawnTree.
 */
export async function prepareTree({ panelEnv = process.env, log = null, signal = null, waitMs = PREPARE_WAIT_MS } = {}, { platform = process.platform, tool = null } = {}) {
  if (platform !== "win32") return;
  const own = tool ?? treeJobTool(panelEnv);
  if (log) own.setLog(log);
  const ready = own.prepare(); // и при отмене: обёртка пригодится следующему запуску
  if (signal?.aborted) return;
  let timer;
  let stop;
  await Promise.race([ready, new Promise((done) => {
    stop = done;
    timer = setTimeout(done, waitMs);
    signal?.addEventListener("abort", done);
  })]);
  clearTimeout(timer);
  signal?.removeEventListener("abort", stop);
}

const isFile = (path) => { try { return statSync(path).isFile(); } catch { return false; } };

/**
 * Файл программы, который запустит обёртка, — тот же, что выбрал бы Node: имя как есть, если с
 * расширением, затем с .com и .exe; без пути — по PATH. null — решает сам Node: не нашлась, путь от
 * текущей папки или найден не .exe и не .com. Пакетный файл (.cmd, .bat) Node без shell не запускает —
 * его аргументы разобрал бы cmd, — и обойти этот отказ через обёртку нельзя.
 */
export function programFile(program, env = process.env, found = isFile) {
  const bare = !/[\\/]/.test(program);
  if (!bare && !win32.isAbsolute(program)) return null;
  const dirs = bare ? pathDirs(env, "win32") : [""];
  const names = [...(win32.extname(program) ? [program] : []), `${program}.com`, `${program}.exe`];
  for (const dir of dirs) {
    for (const name of names) {
      const file = win32.join(dir, name);
      if (found(file)) return /\.(exe|com)$/i.test(file) ? file : null;
    }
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
export function spawnTree(program, args = [], { bound = false, panelEnv = process.env, ...options } = {}, { platform = process.platform, run = spawn, find = programFile, tool = null } = {}) {
  const base = { ...options, windowsHide: true };
  if (platform !== "win32") return run(program, args, { ...base, windowsHide: true, detached: true });
  const own = tool ?? treeJobTool(panelEnv);
  const { [BOUND_ENV]: _outer, ...env } = options.env ?? process.env;
  // shell: Node запустил бы cmd со строкой «программа аргументы…» — то же через обёртку.
  const file = base.shell ? windowsProgram("cmd.exe") : find(program, env);
  const path = file && own.path();
  let child = null; // программа без обёртки
  let refusal = null;
  // Не запустилась и сама программа (нет рабочей папки, строка длиннее предела) — дело не в обёртке:
  // ошибку увидит вызывающий, а обёртка послужит следующим. Строка обёртки длиннее на её путь —
  // программа на самом пределе запускается без неё, и это тоже не поломка.
  const settle = () => {
    if (!refusal || child?.pid === undefined) return;
    if (refusal.code === "ENAMETOOLONG") own.report("program", `${program}: command line is too long for the wrapper, will be stopped by a snapshot`);
    else own.fail(`does not start: ${refusal.message}`);
  };
  if (path) {
    const call = wrappedSpawn(path, file, base.shell ? [program, ...args] : args, { ...base, env: bound ? { ...env, [BOUND_ENV]: "1" } : env }, bound);
    try {
      const wrapper = run(call.program, call.args, { ...call.options, windowsHide: true });
      if (wrapper.pid !== undefined) { trees.set(wrapper, { path, bound, report: own.report }); return wrapper; }
      wrapper.on("error", (error) => { refusal = error; settle(); }); // приходит позже запуска ниже
    } catch (error) { refusal = error; }
  }
  child = run(program, args, { ...base, env, windowsHide: true });
  trees.set(child, { path: null, bound, report: own.report });
  if (!file && child.pid !== undefined) own.report("program", `${program}: not an .exe or .com on PATH, started without the wrapper and will be stopped by a snapshot`);
  settle();
  return child;
}

/** Номер обёртки, если процесс запущен через неё (child.pid — её), иначе null: замеры её не считают. */
export const wrapperPid = (child) => (trees.get(child)?.path ? child.pid : null);

/** Как спрашивать обёртку, когда осталось timeout мс; срок вышел — исключение. */
export function jobRunOptions(timeout) {
  if (timeout <= 0) throw new Error("no answer in time");
  return { encoding: "utf8", timeout, maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] };
}

/** Ответ обёртки: текст; null — такого задания нет. Не ответила в срок или упала — исключение. */
export function jobAnswer(out) {
  if (out.error) throw out.error;
  if (out.status !== 0) throw new Error(`exit ${out.status}`);
  const text = String(out.stdout);
  if (/^NONE\s*$/.test(text)) return null;
  if (!/^(JOB|DONE)\b/.test(text)) throw new Error("unknown answer");
  return text;
}

/** Корни дерева: сам процесс и, если он — обёртка, её программа: под корнем всё — его, даже если команда похожа на службу панели. */
const rootsIn = (rows, pid, wrapped) => [pid, ...(wrapped ? rows.filter((row) => row.ppid === pid).map((row) => row.pid) : [])];

/**
 * Кого снять по ответу members владельца задания pid: { targets, spared } — номера участников; spared —
 * службы панели, другие агенты и всё под ними. launcher — владелец не обёртка, а лаунчер агента: он
 * выходит сам и в targets не входит. owns(участники, снимок) — то ли это задание; не то — исключение.
 */
export function jobTargets(text, pid, { launcher = false, owns = () => true } = {}) {
  const members = new Set(text.slice(0, text.indexOf("\n")).replace(/^JOB ?/, "").trim().split(" ").filter(Boolean).map(Number));
  const { rows } = parseWindowsSnapshot(text);
  if (!owns(members, rows)) throw new Error("the job belongs to another process");
  const { spared } = selectReapTargets(rows, { owned: (row) => members.has(row.pid), roots: rootsIn(rows, pid, !launcher), launchers: true, jobs: parseNestedJobs(text) });
  const keep = new Set(spared.map((row) => row.pid));
  return { targets: [...members].filter((member) => !keep.has(member) && !(launcher && member === pid)), spared: [...keep] };
}

/**
 * Снять участников задания владельца pid: yield — слова вопроса обёртке, обратно — её ответ
 * (jobAnswer). Спрашивают по-разному: killTree синхронно (stopJob), служба агентов — не блокируя цикл
 * (agent-stop.mjs). У лаунчера (launcher, как у jobTargets) круг один: оставшееся он убирает сам, и второй
 * круг снял бы его уборщика. Исключение — не вышло, решает запасной путь.
 */
export function* stopRounds(pid, options = {}) {
  for (let round = 0; round < KILL_ROUNDS; round++) {
    const members = yield ["members", String(pid)];
    if (members === null) {
      if (round > 0) return; // снято прошлым кругом, и обёртка вышла вслед за программой
      throw new Error("the job is not found");
    }
    const { targets, spared } = jobTargets(members, pid, options);
    if (!targets.length) return;
    const byNumber = options.launcher || spared.length > 0;
    if ((yield ["kill", String(pid), ...(byNumber ? targets.map(String) : ["all"])]) === null || !byNumber || options.launcher) return;
  }
  throw new Error("processes keep starting");
}

/** Снять участников задания обёртки pid синхронно. */
function stopJob(path, pid, run, now = Date.now) {
  const deadline = now() + STOP_TIMEOUT_MS;
  const rounds = stopRounds(pid);
  let step = rounds.next();
  while (!step.done) step = rounds.next(jobAnswer(run(path, step.value, { ...jobRunOptions(deadline - now()), windowsHide: true })));
}

/** Потомки корня по снимку со временем запуска, глубокие первыми, — без тех, кого щадит и задание. */
export function treeTargets(rows, pid, roots = [pid]) {
  const tree = [...descendants(indexSnapshot(rows), pid)];
  const inTree = new Set(tree.map((row) => row.pid));
  const spared = new Set(selectReapTargets(rows, { owned: (row) => inTree.has(row.pid), roots, launchers: true }).spared);
  return tree.filter((row) => !spared.has(row)).reverse();
}

/** Снять потомков по снимку. bound — всех: щадить там некого. Снимка нет — исключение. */
function killDescendants(pid, { path, bound }, snapshot, kill) {
  const rows = snapshot();
  const targets = bound ? [...descendants(indexSnapshot(rows), pid)].reverse() : treeTargets(rows, pid, rootsIn(rows, pid, Boolean(path)));
  for (const row of targets) { try { kill(row.pid); } catch { /* уже вышел */ } }
}

/** Снять процесс, запущенный spawnTree, и всё, что он запустил. Процесс не запустился (нет pid) — ничего. */
export function killTree(child, { platform = process.platform, snapshot = () => takeWindowsSnapshotSync({ timeoutMs: SNAPSHOT_TIMEOUT_MS }), kill = (pid) => process.kill(pid), run = spawnSync, tree = trees.get(child) } = {}) {
  if (!child?.pid) return;   // kill(-0) снял бы группу самого вызывающего
  if (platform !== "win32") {
    try { process.kill(-child.pid, "SIGKILL"); } catch { try { child.kill("SIGKILL"); } catch { /* уже нет */ } }
    return;
  }
  // Уже вышел: номер мог достаться чужому процессу.
  if ((child.exitCode ?? null) !== null || (child.signalCode ?? null) !== null) return;
  // Без spawnTree (сторож без обёртки снимает движок) — как не bound: по снимку, щадя чужое.
  const { path, bound, report } = tree ?? { path: null, bound: false, report: (kind, text) => console.error(`[process job] ${text}`) };
  let done = Boolean(path) && bound; // снята обёртка — остальное снимает система
  if (path && !bound) {
    try { stopJob(path, child.pid, run); done = true; } catch (error) { report("stop", `wrapper did not stop the job, using a snapshot: ${error.message}`); }
  }
  if (!done) {
    try { killDescendants(child.pid, { path, bound }, snapshot, kill); } catch (error) { report("snapshot", `no process snapshot, only the process itself is stopped: ${error.message}`); }
  }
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
