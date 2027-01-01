// Раскладка каталогов агентов по проектам (просьба владельца 13.12.2026): вместо
// data/agents/<движок>/<агент> — data/projects/<проект>/<агент>, чтобы данные агента
// находились через его проект.
//
// Каталоги переименовываются, а не копируются: всё внутри (разговор, токен, доступы, архив
// чата, вложения) остаётся тем же, места не прибавляется. Записанные внутри полные пути
// (архив чата, состояние моста Codex) переписываются на новые. Порядок:
//   0. --wait <мин>: дождаться, пока занятые агенты (посреди хода) закончат, — не дольше
//      стольких минут; не дождался — переезд не начинается, ничего не остановлено;
//   1. служба останавливает агентов и таймеры (stopEverything), веб-панель работает и
//      показывает ход;
//   2. веб-панель останавливается, каталоги переезжают, каждый — одним переименованием;
//   3. метка liver-data.json получает layout: 2 — с этого момента панель и агенты берут
//      каталоги из projects (console-core/paths.mjs, projectsRoot);
//   4. служба и веб-панель поднимаются, служба запускает тех, кто работал (restoreRunning).
// Каждый шаг пишется в projects-move.progress.json (console-core/move-progress.mjs): его
// показывает страница, и пока идут шаги 1–2, никто не поднимает службу и сервер заново.
// Сбой до метки — уже переехавшие возвращаются, служба поднимается как была. Процесс убит или
// пропало питание — остаётся журнал data/projects-move.pending.json, и следующий запуск панели
// (web-panel/open.mjs, recoverMove) доводит переезд до конца или возвращает всё назад.
//
// Владелец запускает переезд кнопкой на странице «Место на диске» (web-panel, /api/layout).
//
//   node install/move-to-projects.mjs plan           — что и куда; ничего не меняет
//   node install/move-to-projects.mjs run [--detach] [--wait <мин>] — переезд; --detach:
//                                                      отдельным процессом с журналом (агент,
//                                                      запустивший его, тоже остановится);
//                                                      --wait — сначала дождаться занятых
//   node install/move-to-projects.mjs rollback       — вернуть, с нынешними данными

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, rmdirSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { engineOfDir, rewriteRecords } from "../console-core/agent-place.mjs";
import { loadConfig } from "../console-core/config.mjs";
import { engineIdOf } from "../console-core/engines.mjs";
import { readJsonOrDefault, readJsonRequired, writeFileAtomic } from "../console-core/fsutil.mjs";
import { LIVER_MARKER, OUTSIDE_PROJECT, PROJECTS_LAYOUT, configPath, consoleHome, liverDataRoot, secretaryRoot } from "../console-core/paths.mjs";
import { isPathWithin } from "../console-core/platform/paths.mjs";
import { pidAlive } from "../console-core/platform/processes.mjs";
import { busyAgents, registryOrNull, writeMoveProgress } from "../console-core/move-progress.mjs";
import { panelTranslator } from "../console-core/i18n.mjs";
import { projectsMoveFile as pendingFile, unfinishedMove, unfinishedMoveError } from "../console-core/move-pending.mjs";
import { undoJournal } from "../console-core/undo-journal.mjs";
import { MOVE_BUSY, MoveError, holdPanelStopped, liverMovePending, moverAlive, endLiverMove, renameBack, restoreDecisions, restoreRunning, startEverything, stopEverything, stopWebPanel, withMoveLock } from "./move-to-liver.mjs";

const OVERRIDES = ["AGENT_CONSOLE_HOME", "AGENT_CONSOLE_CLAUDE_CHANNELS", "AGENT_CONSOLE_CODEX_CHANNELS"];
// Codex первым: работающий агент старой схемы (вне реестра) сохраняет имя, по нему одобрен доступ.
const ENGINES = ["codex", "claude"];
const readMarker = (root) => readJsonRequired(join(root, LIVER_MARKER));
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
      const agent = config.agents.find((a) => a.id === id && engineIdOf(a) === engine);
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

/** Переименовать по списку [откуда, куда]; сделанное записывается в журнал отката. */
function renameAll(pairs, journal, log) {
  for (const [from, to] of pairs) {
    try { journal.rename(from, to); } catch (error) { throw new MoveError("folder-busy", { path: from }, `${from} не перенести (${error.code ?? error.message}): папка занята?`); }
    log(`${from} → ${to}`);
  }
}
const removeEmpty = (...dirs) => { for (const dir of dirs) { try { rmdirSync(dir); } catch { /* нет или не пуста */ } } };

/** Работающие агенты этих каталогов: переехать под живым нельзя, он писал бы на старое место. */
export function liveAgentDirs(dirs) {
  return dirs.filter((dir) => [[dir, "bot.pid"], [dir, "state", "bridge.pid"], [dir, "router", "status.json"]].some((parts) => {
    try {
      const text = readFileSync(join(...parts), "utf8").trim();
      const pid = Number(text.startsWith("{") ? JSON.parse(text).pid : text);
      return Number.isInteger(pid) && pid > 0 && pidAlive(pid);
    } catch { return false; }
  }));
}

function setLayout(root, layout) {
  const { layout: _, projectsAt, ...marker } = readMarker(root);
  writeFileAtomic(join(root, LIVER_MARKER), `${JSON.stringify(layout ? { ...marker, layout, projectsAt: new Date().toISOString() } : marker, null, 2)}\n`);
}

/** После метки: пути в записях — на новые. Повтор безвреден. Новые пути мост Codex допишет в разговор сам. */
function finishMove(root, pairs) {
  rewriteRecords(pairs.map(([, to]) => to), pairs);
  rmSync(pendingFile(root), { force: true });
}

/**
 * Переименования, метка, записи — с журналом на случай обрыва. plan() → { root, pairs } — под
 * замком переездов, после возврата оборванного: два переезда не начнутся на одном плане.
 * layout — раскладка после.
 */
function relocate(env, plan, layout, { log, finish = () => {} }) {
  const note = (pid, { root, pairs }) => writeFileAtomic(pendingFile(root), `${JSON.stringify({ pid, at: new Date().toISOString(), layout, pairs })}\n`);
  const planned = withMoveLock(env, () => {
    endMove({ env, log });
    if (movePending(env)) throw new Error("переезд каталогов уже идёт");
    const found = plan();
    const live = liveAgentDirs(found.pairs.map(([from]) => from));
    if (live.length) throw new MoveError("agents-alive", { names: live.map((dir) => basename(dir)).join(", ") }, `агенты ещё работают: ${live.map((dir) => basename(dir)).join(", ")}`);
    note(process.pid, found);
    return found;
  });
  const { root, pairs } = planned;
  const journal = undoJournal();
  try {
    renameAll(pairs, journal, log);
    finish();
    setLayout(root, layout);
  } catch (error) {
    const stranded = journal.rollback();
    for (const { what, error: e } of stranded) log(`ВНИМАНИЕ: ${what} не вернулся на место: ${e.message}`);
    // Вернулось не всё — запись остаётся: вернёт следующий запуск панели (pid 0 — этот процесс уже не вернёт).
    if (!stranded.length) { rmSync(pendingFile(root), { force: true }); throw error; }
    try { note(0, planned); } catch (e) { log(`запись о незавершённом переезде не обновлена: ${e.message}`); }
    const paths = stranded.map(({ what }) => what).join(", ");
    throw new MoveError("stranded", { paths }, `${error.message}; не вернулись на место: ${paths} — их вернёт следующий запуск панели`);
  }
  // Дальше назад не возвращаемся: каталоги и метка уже согласованы, записи допишет и повтор.
  try { finishMove(root, pairs); } catch (error) { log(`пути в записях допишутся при следующем запуске: ${error.message}`); }
  return planned;
}

/**
 * Оборванный переезд: метка уже новая — дописать записи, ещё прежняя — вернуть каталоги. Сначала —
 * оборванный переезд данных в Liver (move-to-liver.mjs): до его метки папки Liver ещё нет.
 */
export function recoverMove(options = {}) {
  const { env = process.env } = options;
  return (liverMovePending(env) || movePending(env)) && withMoveLock(env, () => endMove(options), options);
}

/**
 * Перед подъёмом панели: закончить оборванный переезд, а не вышло — исключение с причиной и
 * советом на языке панели. Поднимать её тогда нельзя: папки не там, где их ждёт метка.
 * Не дописались только записи в уже переехавших папках — не помеха, допишет следующий запуск.
 */
export function settleMove({ env = process.env, log = () => {}, waitMs = 30_000 } = {}) {
  let failure = null;
  try { recoverMove({ env, log, waitMs }); } catch (error) { failure = error; }
  const unfinished = unfinishedMove(env);
  if (!unfinished) { if (failure) log(failure.message); return; }
  // Переезд жив или его заканчивает другой запуск: панель поднимет он.
  if (!failure || failure.code === MOVE_BUSY) throw new Error(panelTranslator(env)("open.move_running"));
  throw unfinishedMoveError(env, failure.path ? `${failure.path} — ${failure.code}` : failure.message);
}

/** Есть ли запись о незавершённом переезде каталогов. */
function movePending(env) {
  const root = liverDataRoot(env);
  return Boolean(root) && existsSync(pendingFile(root));
}

/** recoverMove под withMoveLock. */
function endMove({ env = process.env, log = () => {} } = {}) {
  endLiverMove({ env, log });
  const root = liverDataRoot(env);
  if (!root || !existsSync(pendingFile(root))) return false;
  const { pid, at, layout, pairs } = readJsonRequired(pendingFile(root));
  if (pid !== process.pid && moverAlive({ pid, at })) return false;
  if (Number(readMarker(root).layout ?? 0) === Number(layout)) { finishMove(root, pairs); log("переезд доведён до конца"); return true; }
  for (const [from, to] of [...pairs].reverse()) {
    if (!existsSync(to)) continue;
    // Агента успели запустить, и на старом месте появился пустой каталог: настоящий — в to.
    if (existsSync(from)) renameBack(from, join(consoleHome(env), `${basename(from)}-после-сбоя-${Date.now()}`));
    renameBack(to, from);
  }
  rmSync(pendingFile(root), { force: true });
  removeEmpty(...dirsIn(join(root, "projects")).map((p) => join(root, "projects", p)), join(root, "projects"));
  log("оборванный переезд отменён: каталоги на прежних местах");
  return true;
}

/** Переезд данных. Службу не трогает: её останавливает и поднимает run(). */
export function moveToProjects({ env = process.env, log = () => {}, finish } = {}) {
  const { root, moves } = relocate(env, () => {
    const plan = planProjects({ env });
    if (plan.problems.length) throw new Error(plan.problems.join("; "));
    return { ...plan, pairs: plan.moves.map((m) => [m.from, m.to]) };
  }, PROJECTS_LAYOUT, { log, finish });
  // Общий журнал пробуждений панели лежал рядом с каталогами агентов Claude.
  const wake = join(root, "agents", "claude", "wake.log");
  if (existsSync(wake) && !existsSync(join(consoleHome(env), "wake.log"))) { try { renameSync(wake, join(consoleHome(env), "wake.log")); } catch { /* останется */ } }
  removeEmpty(join(root, "agents", "claude"), join(root, "agents", "codex"), join(root, "agents"));
  return { root, moves };
}

/** Назад, с нынешними данными и нынешним списком агентов. Служба должна быть остановлена. */
export function rollbackProjects({ env = process.env, log = () => {}, finish } = {}) {
  const { root, pairs } = relocate(env, () => planRollback(env), 0, { log, finish });
  removeEmpty(...dirsIn(join(root, "projects")).map((p) => join(root, "projects", p)), join(root, "projects"));
  return { pairs };
}

function planRollback(env) {
  const root = liverDataRoot(env);
  if (!root || Number(readMarker(root).layout) !== PROJECTS_LAYOUT) throw new Error("агенты не разложены по проектам: возвращать нечего");
  const engines = new Map((loadConfig(configPath(env))?.agents ?? []).map((a) => [a.id, engineIdOf(a)]));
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
  return { root, pairs };
}

/** Итог последнего переезда — для страницы панели: она перезапускается посреди него. */
const resultFile = (env) => join(consoleHome(env), "projects-move.json");
export function readMoveResult(env = process.env) {
  return readJsonOrDefault(resultFile(env), null);
}
const saveResult = (result, env = process.env) => writeFileAtomic(resultFile(env), `${JSON.stringify({ at: new Date().toISOString(), ...result })}\n`);

/**
 * Переезд отдельным процессом: служба и веб-панель, которая его запустила, остановятся.
 * waitMinutes — сначала дождаться занятых агентов (run --wait <мин>); без него занятые
 * прерываются сразу.
 */
export function launchMove(command = "run", { env = process.env, spawnImpl = spawn, waitMinutes = 0 } = {}) {
  const base = dirname(liverDataRoot(env));
  const logFile = join(base, "переезд.log");
  const fd = openSync(logFile, "a");
  const args = [fileURLToPath(import.meta.url), command, ...(waitMinutes > 0 ? ["--wait", String(waitMinutes)] : [])];
  const child = spawnImpl(process.execPath, args, { detached: true, stdio: ["ignore", fd, fd], windowsHide: true, cwd: base, env });
  child.unref();
  return { pid: child.pid, logFile };
}

/**
 * Дождаться, пока занятые агенты (посреди хода) закончат: не дольше minutes. Служба тем
 * временем работает как обычно. Не дождался — MoveError busy-timeout: ничего не остановлено.
 */
export async function waitForIdle(env, { minutes, progress = () => {}, log = () => {}, stepMs = 3000, now = () => Date.now() } = {}) {
  const { readFleetStatus } = await import("../console-core/agent-status.mjs");
  const until = now() + minutes * 60_000;
  let lastNames = "";
  for (;;) {
    const busy = busyAgents(readFleetStatus(env), registryOrNull(env));
    if (!busy.length) return;
    const names = busy.map((a) => a.name).join(", ");
    if (now() >= until) throw new MoveError("busy-timeout", { names, minutes }, `за ${minutes} мин не закончили: ${names} — переезд не начат, всё работает как было`);
    if (names !== lastNames) { log(`жду, пока закончат: ${names}`); lastNames = names; }
    progress({ step: "waiting", names, until: new Date(until).toISOString() });
    await new Promise((r) => setTimeout(r, stepMs));
  }
}

/**
 * Остановить всё, выполнить действие с данными, поднять всё, как было: решения службы — те
 * же, кто работал — снова работает (restoreRunning), и при удаче, и при сбое.
 * progress(запись шага) — для страницы (writeMoveProgress). Метка «панель остановлена
 * нарочно» (holdPanelStopped, console-core/panel-stop-mark.mjs) — от остановки до подъёма,
 * при сбое тоже: пока она стоит, службу и сервер никто не поднимает.
 *
 * Остановка, подъём и метка передаются явно (LIVE_STEPS — настоящие): по умолчанию здесь
 * нет ничего, что тронуло бы панель машины, — проверка, забывшая подмену, получит отказ,
 * а не остановленную настоящую панель.
 */
export const LIVE_STEPS = Object.freeze({ stop: stopEverything, stopPanel: stopWebPanel, start: startEverything, raise: restoreRunning, hold: holdPanelStopped });
export async function withStopped(action, { env = process.env, log, progress = () => {}, stop, stopPanel, start, raise, hold } = {}) {
  const missing = Object.entries({ stop, stopPanel, start, raise, hold }).filter(([, step]) => typeof step !== "function").map(([name]) => name);
  if (missing.length) throw new Error(`withStopped: не переданы ${missing.join(", ")} (настоящие — LIVE_STEPS)`);
  const saved = { decisions: null, stoppedSecretaries: [], before: [] };
  const restore = () => restoreDecisions({ panel: consoleHome(env), secretary: secretaryRoot(env) }, saved.decisions, saved.stoppedSecretaries);
  const release = await hold(env);
  const comeBack = async () => {
    release();
    progress({ step: "starting" });
    await start(log);
    progress({ step: "restoring" });
    await raise(env, saved.before, log).catch((e) => log(`агенты не поднялись: ${e.message}`));
  };
  let result;
  try {
    progress({ step: "stopping", done: 0, total: 0, waiting: "" });
    // Веб-панель — после агентов, перед самими папками: до того страница показывает ход.
    await stop(env, log, saved, { stopPanel: false, progress: ({ done, total, waiting }) => progress({ step: "stopping", done, total, waiting: waiting.join(", ") }) });
    progress({ step: "moving" });
    await stopPanel(env, log);
    result = action(restore);
  } catch (error) {
    log(error.code === "stranded" ? `не удалось: ${error.message}` : `не удалось, всё осталось на прежних местах: ${error.message}`);
    try { restore(); } catch (e) { log(`решения службы не вернулись: ${e.message}`); }
    await comeBack().catch((e) => log(`панель не поднялась: ${e.message}`));
    throw error;
  }
  await comeBack();
  return result;
}

/** --wait <мин>: сколько ждать занятых агентов, 0 — не ждать. */
function waitFlag(flags) {
  const i = flags.indexOf("--wait");
  const minutes = i >= 0 ? Number(flags[i + 1]) : 0;
  return Number.isFinite(minutes) && minutes > 0 ? Math.min(Math.round(minutes), 60) : 0;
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
      const { pid, logFile } = launchMove(command, { waitMinutes: waitFlag(flags) });
      console.log(`Идёт отдельным процессом (pid ${pid}), журнал: ${logFile}`);
    } else if (command === "run") {
      if (problems.length) throw new Error(problems.join("; "));
      rmSync(resultFile(process.env), { force: true });
      const progress = (step) => { try { writeMoveProgress(process.env, step); } catch (error) { log(`ход переезда не записан: ${error.message}`); } };
      const failure = (error) => ({ ok: false, error: error.message, code: error.code ?? "other", params: error.params ?? {} });
      // Итог пишется до подъёма панели: поднявшаяся страница уже покажет его.
      const move = (finish) => { const done = moveToProjects({ log, finish }); saveResult({ ok: true }); return done; };
      try {
        const minutes = waitFlag(flags);
        if (minutes > 0) await waitForIdle(process.env, { minutes, progress, log });
        await withStopped((finish) => { try { return move(finish); } catch (error) { saveResult(failure(error)); throw error; } }, { ...LIVE_STEPS, log, progress });
      } catch (error) {
        // Служба не остановилась или занятые не закончили — до данных не дошло.
        if (readMoveResult() === null) saveResult(failure(error));
        progress({ step: "failed", code: error.code ?? "other" });
        throw error;
      }
      progress({ step: "done" });
      log(`готово: ${join(root, "projects")}`);
    } else if (command === "rollback") {
      const progress = (step) => { try { writeMoveProgress(process.env, step); } catch (error) { log(`ход отката не записан: ${error.message}`); } };
      try { await withStopped((finish) => rollbackProjects({ log, finish }), { ...LIVE_STEPS, log, progress }); } catch (error) { progress({ step: "failed", code: error.code ?? "other" }); throw error; }
      progress({ step: "done" });
      log("вернул прежнюю раскладку");
    } else {
      console.error("node install/move-to-projects.mjs plan | run [--detach] [--wait <мин>] | rollback [--detach]");
      process.exit(2);
    }
  } catch (error) {
    console.error(`[${new Date().toISOString()}] ошибка: ${error.message}`);
    process.exit(1);
  }
}
