// Раскладка каталогов агентов по проектам (просьба владельца 13.12.2026): вместо
// data/agents/<движок>/<агент> — data/projects/<проект>/<агент>, чтобы данные агента
// находились через его проект.
//
// Каталоги переименовываются, а не копируются: всё внутри (разговор, токен, доступы, архив
// чата, вложения) остаётся тем же, места не прибавляется. Записанные внутри полные пути
// (архив чата, состояние моста Codex) переписываются на новые. Порядок:
//   1. служба останавливает агентов, таймеры и веб-панель (stopEverything);
//   2. каталоги переезжают, каждый — одним переименованием;
//   3. метка liver-data.json получает layout: 2 — с этого момента панель и агенты берут
//      каталоги из projects (console-core/paths.mjs, projectsRoot);
//   4. служба поднимает тех, кто работал.
// Сбой до метки — уже переехавшие возвращаются, служба поднимается как была. Процесс убит или
// пропало питание — остаётся журнал data/projects-move.pending.json, и следующий запуск панели
// (web-panel/open.mjs, recoverMove) доводит переезд до конца или возвращает всё назад.
//
// Владелец запускает переезд кнопкой на странице «Место на диске» (web-panel, /api/layout).
//
//   node install/move-to-projects.mjs plan           — что и куда; ничего не меняет
//   node install/move-to-projects.mjs run [--detach] — переезд; --detach: отдельным процессом
//                                                      с журналом (агент, запустивший его,
//                                                      тоже остановится)
//   node install/move-to-projects.mjs rollback       — вернуть, с нынешними данными

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, rmdirSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { engineOfDir, rewriteRecords } from "../console-core/agent-place.mjs";
import { loadConfig } from "../console-core/config.mjs";
import { writeFileAtomic } from "../console-core/fsutil.mjs";
import { LIVER_MARKER, OUTSIDE_PROJECT, PROJECTS_LAYOUT, configPath, consoleHome, liverDataRoot, secretaryRoot } from "../console-core/paths.mjs";
import { isPathWithin } from "../console-core/platform/paths.mjs";
import { restoreDecisions, startEverything, stopEverything } from "./move-to-liver.mjs";

const OVERRIDES = ["AGENT_CONSOLE_HOME", "AGENT_CONSOLE_CLAUDE_CHANNELS", "AGENT_CONSOLE_CODEX_CHANNELS"];
// Codex первым: работающий агент старой схемы (вне реестра) сохраняет имя, по нему одобрен доступ.
const ENGINES = ["codex", "claude"];
const readMarker = (root) => JSON.parse(readFileSync(join(root, LIVER_MARKER), "utf8"));
const dirsIn = (dir) => (existsSync(dir) ? readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name) : []);

/** Что переезжает: { root, moves: [{engine, id, project, from, to}], problems }. */
export function planProjects({ env = process.env } = {}) {
  const root = liverDataRoot(env);
  if (!root) return { root, moves: [], problems: [`данные не в папке Liver (нет ${LIVER_MARKER}): сначала install/move-to-liver.mjs`] };
  const problems = OVERRIDES.filter((name) => String(env[name] ?? "").trim()).map((name) => `задана ${name}: переезд только для мест по умолчанию`);
  if (Number(readMarker(root).layout) === PROJECTS_LAYOUT) problems.push("агенты уже разложены по проектам");
  const config = loadConfig(configPath(env)) ?? { agents: [], projects: [] };
  const agentsRoot = join(root, "agents");
  for (const project of config.projects) {
    for (const dir of [project.workDir, project.dataDir]) {
      if (dir && isPathWithin(dir, agentsRoot)) problems.push(`папка проекта ${project.id} лежит в ${agentsRoot}: перенесите её в другое место`);
    }
  }
  const moves = [];
  for (const engine of ENGINES) {
    for (const id of dirsIn(join(agentsRoot, engine))) {
      const agent = config.agents.find((a) => a.id === id && (a.engine === "codex" ? "codex" : "claude") === engine);
      const project = agent?.project || OUTSIDE_PROJECT;
      let to = join(root, "projects", project, id);
      // Остатки убранных агентов обоих движков с одним id — рядом, ничего не теряя.
      if (moves.some((m) => m.to === to)) to = `${to}_${engine}`;
      moves.push({ engine, id, project, from: join(agentsRoot, engine, id), to });
    }
  }
  for (const m of moves) if (existsSync(m.to)) problems.push(`${m.to} уже есть`);
  return { root, moves, problems };
}

/** Переименовать по списку [откуда, куда]; сбой — уже сделанное возвращается. */
function renameAll(pairs, log) {
  const done = [];
  try {
    for (const [from, to] of pairs) {
      mkdirSync(dirname(to), { recursive: true });
      try { renameSync(from, to); } catch (error) { throw new Error(`${from} не перенести (${error.code ?? error.message}): папка занята?`); }
      done.push([from, to]);
      log(`${from} → ${to}`);
    }
  } catch (error) {
    undo(done, log);
    throw error;
  }
  return done;
}
function undo(done, log) {
  for (const [from, to] of [...done].reverse()) { try { mkdirSync(dirname(from), { recursive: true }); renameSync(to, from); } catch (e) { log(`ВНИМАНИЕ: ${to} не вернулся в ${from}: ${e.message}`); } }
}
const removeEmpty = (...dirs) => { for (const dir of dirs) { try { rmdirSync(dir); } catch { /* нет или не пуста */ } } };

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (error) { return error.code === "EPERM"; } };
/** Работающие агенты этих каталогов: переехать под живым нельзя, он писал бы на старое место. */
export function liveAgentDirs(dirs) {
  return dirs.filter((dir) => [[dir, "bot.pid"], [dir, "state", "bridge.pid"], [dir, "router", "status.json"]].some((parts) => {
    try {
      const text = readFileSync(join(...parts), "utf8").trim();
      const pid = Number(text.startsWith("{") ? JSON.parse(text).pid : text);
      return Number.isInteger(pid) && pid > 0 && alive(pid);
    } catch { return false; }
  }));
}

const pendingFile = (root) => join(root, "projects-move.pending.json");

function setLayout(root, layout) {
  const { layout: _, projectsAt, ...marker } = readMarker(root);
  writeFileAtomic(join(root, LIVER_MARKER), `${JSON.stringify(layout ? { ...marker, layout, projectsAt: new Date().toISOString() } : marker, null, 2)}\n`);
}

/** После метки: пути в записях — на новые, мосту Codex — прежнее место. Повтор безвреден. */
function finishMove(root, pairs) {
  rewriteRecords(pairs.map(([, to]) => to), pairs);
  for (const [from, to] of pairs) {
    const file = join(to, "state", "state.json");
    if (!existsSync(file)) continue;
    const state = JSON.parse(readFileSync(file, "utf8"));
    writeFileAtomic(file, `${JSON.stringify({ ...state, movedFrom: [...new Set([...(state.movedFrom ?? []), join(from, "state")])].filter((dir) => dir !== join(to, "state")) }, null, 2)}\n`);
  }
  rmSync(pendingFile(root), { force: true });
}

/** Переименования, метка, записи — с журналом на случай обрыва. layout — раскладка после. */
function relocate(root, pairs, layout, { log, finish = () => {} }) {
  const live = liveAgentDirs(pairs.map(([from]) => from));
  if (live.length) throw new Error(`агенты ещё работают: ${live.map((dir) => basename(dir)).join(", ")}`);
  writeFileAtomic(pendingFile(root), `${JSON.stringify({ pid: process.pid, layout, pairs })}\n`);
  let done = [];
  try {
    done = renameAll(pairs, log);
    finish();
    setLayout(root, layout);
  } catch (error) {
    undo(done, log);
    rmSync(pendingFile(root), { force: true });
    throw error;
  }
  // Дальше назад не возвращаемся: каталоги и метка уже согласованы, записи допишет и повтор.
  try { finishMove(root, pairs); } catch (error) { log(`пути в записях допишутся при следующем запуске: ${error.message}`); }
}

/** Оборванный переезд: метка уже новая — дописать записи, ещё прежняя — вернуть каталоги. */
export function recoverMove({ env = process.env, log = () => {} } = {}) {
  const root = liverDataRoot(env);
  if (!root || !existsSync(pendingFile(root))) return false;
  const { pid, layout, pairs } = JSON.parse(readFileSync(pendingFile(root), "utf8"));
  if (pid !== process.pid && alive(pid)) return false;
  if (Number(readMarker(root).layout ?? 0) === Number(layout)) { finishMove(root, pairs); log("переезд доведён до конца"); return true; }
  for (const [from, to] of [...pairs].reverse()) {
    if (!existsSync(to)) continue;
    // Агента успели запустить, и на старом месте появился пустой каталог: настоящий — в to.
    if (existsSync(from)) renameSync(from, join(consoleHome(env), `${basename(from)}-после-сбоя-${Date.now()}`));
    mkdirSync(dirname(from), { recursive: true });
    renameSync(to, from);
  }
  rmSync(pendingFile(root), { force: true });
  removeEmpty(...dirsIn(join(root, "projects")).map((p) => join(root, "projects", p)), join(root, "projects"));
  log("оборванный переезд отменён: каталоги на прежних местах");
  return true;
}

/** Переезд данных. Службу не трогает: её останавливает и поднимает run(). */
export function moveToProjects({ env = process.env, log = () => {}, finish } = {}) {
  recoverMove({ env, log });
  const { root, moves, problems } = planProjects({ env });
  if (problems.length) throw new Error(problems.join("; "));
  relocate(root, moves.map((m) => [m.from, m.to]), PROJECTS_LAYOUT, { log, finish });
  // Общий журнал пробуждений панели лежал рядом с каталогами агентов Claude.
  const wake = join(root, "agents", "claude", "wake.log");
  if (existsSync(wake) && !existsSync(join(consoleHome(env), "wake.log"))) { try { renameSync(wake, join(consoleHome(env), "wake.log")); } catch { /* останется */ } }
  removeEmpty(join(root, "agents", "claude"), join(root, "agents", "codex"), join(root, "agents"));
  return { root, moves };
}

/** Назад, с нынешними данными и нынешним списком агентов. Служба должна быть остановлена. */
export function rollbackProjects({ env = process.env, log = () => {}, finish } = {}) {
  recoverMove({ env, log });
  const root = liverDataRoot(env);
  if (!root || Number(readMarker(root).layout) !== PROJECTS_LAYOUT) throw new Error("агенты не разложены по проектам: возвращать нечего");
  const engines = new Map((loadConfig(configPath(env))?.agents ?? []).map((a) => [a.id, a.engine === "codex" ? "codex" : "claude"]));
  const pairs = [];
  for (const project of dirsIn(join(root, "projects"))) {
    for (const name of dirsIn(join(root, "projects", project))) {
      const from = join(root, "projects", project, name);
      const leftover = /^(.+)_(claude|codex)(-\d+)?$/.exec(name);
      const engine = leftover?.[2] ?? (project === OUTSIDE_PROJECT ? null : engines.get(name)) ?? (engineOfDir(from) || "claude");
      pairs.push([from, join(root, "agents", engine, leftover ? `${leftover[1]}${leftover[3] ?? ""}` : name)]);
    }
  }
  const targets = pairs.map(([, to]) => to);
  const busy = targets.filter((to, i) => existsSync(to) || targets.indexOf(to) !== i);
  if (busy.length) throw new Error(`на прежних местах уже что-то есть: ${busy.join(", ")}`);
  relocate(root, pairs, 0, { log, finish });
  removeEmpty(...dirsIn(join(root, "projects")).map((p) => join(root, "projects", p)), join(root, "projects"));
  return { pairs };
}

/** Итог последнего переезда — для страницы панели: она перезапускается посреди него. */
const resultFile = (env) => join(consoleHome(env), "projects-move.json");
export function readMoveResult(env = process.env) {
  try { return JSON.parse(readFileSync(resultFile(env), "utf8")); } catch { return null; }
}
const saveResult = (result, env = process.env) => writeFileAtomic(resultFile(env), `${JSON.stringify({ at: new Date().toISOString(), ...result })}\n`);

/** Переезд отдельным процессом: служба и веб-панель, которая его запустила, остановятся. */
export function launchMove(command = "run", { env = process.env, spawnImpl = spawn } = {}) {
  const base = dirname(liverDataRoot(env));
  const logFile = join(base, "переезд.log");
  const fd = openSync(logFile, "a");
  const child = spawnImpl(process.execPath, [fileURLToPath(import.meta.url), command], { detached: true, stdio: ["ignore", fd, fd], windowsHide: true, cwd: base, env });
  child.unref();
  return { pid: child.pid, logFile };
}

/** Остановить всё, выполнить действие с данными, поднять всё, как было. */
async function withStopped(action, { env = process.env, log }) {
  const saved = { decisions: null, stoppedSecretaries: [] };
  const restore = () => restoreDecisions({ panel: consoleHome(env), secretary: secretaryRoot(env) }, saved.decisions, saved.stoppedSecretaries);
  let result;
  try {
    await stopEverything(env, log, saved);
    result = action(restore);
  } catch (error) {
    log(`не удалось, всё осталось на прежних местах: ${error.message}`);
    try { restore(); } catch (e) { log(`решения службы не вернулись: ${e.message}`); }
    await startEverything(log).catch((e) => log(`панель не поднялась: ${e.message}`));
    throw error;
  }
  await startEverything(log);
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [command = "plan", ...flags] = process.argv.slice(2);
  const log = (line) => console.log(`[${new Date().toISOString()}] ${line}`);
  try {
    const { root, moves, problems } = planProjects();
    if (command === "plan" && root && existsSync(pendingFile(root))) console.log("  прошлый переезд оборвался: его закончит запуск панели");
    if (command === "plan") {
      for (const m of moves) console.log(`  ${m.engine}/${basename(m.from)} → projects/${m.project}/${basename(m.to)}`);
      for (const p of problems) console.log(`  нельзя: ${p}`);
      process.exit(problems.length ? 1 : 0);
    } else if (["run", "rollback"].includes(command) && flags.includes("--detach")) {
      if (command === "run" && problems.length) throw new Error(problems.join("; "));
      const { pid, logFile } = launchMove(command);
      console.log(`Идёт отдельным процессом (pid ${pid}), журнал: ${logFile}`);
    } else if (command === "run") {
      if (problems.length) throw new Error(problems.join("; "));
      rmSync(resultFile(process.env), { force: true });
      // Итог пишется до подъёма панели: поднявшаяся страница уже покажет его.
      const move = (finish) => { const done = moveToProjects({ log, finish }); saveResult({ ok: true }); return done; };
      try { await withStopped((finish) => { try { return move(finish); } catch (error) { saveResult({ ok: false, error: error.message }); throw error; } }, { log }); } catch (error) {
        // Служба не остановилась — до данных не дошло.
        if (readMoveResult() === null) saveResult({ ok: false, error: error.message });
        throw error;
      }
      log(`готово: ${join(root, "projects")}`);
    } else if (command === "rollback") {
      await withStopped((finish) => rollbackProjects({ log, finish }), { log });
      log("вернул прежнюю раскладку");
    } else {
      console.error("node install/move-to-projects.mjs plan | run [--detach] | rollback [--detach]");
      process.exit(2);
    }
  } catch (error) {
    console.error(`[${new Date().toISOString()}] ошибка: ${error.message}`);
    process.exit(1);
  }
}
