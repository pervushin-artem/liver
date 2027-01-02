// Переезд данных в папку Liver: одна общая папка, внутри
// код приложения и данные приложения, без скрытых кешей по профилю.
//
// Было: %USERPROFILE%\.agent-console (реестр, 2FA, таймеры), .claude\channels\<id> и
// .codex\channels\<id> (каталоги агентов), .secretary. Стало: %USERPROFILE%\Desktop\Liver\data\
// panel, agents\claude\<id>, agents\codex\<id>, secretary. Переезжают только каталоги
// агентов из реестра: прочее в .claude\channels (например, Telegram самого Claude) не наше.
// Записи разговоров (.claude\projects, .codex\sessions) — данные самих Claude Code и Codex,
// они остаются на месте.
//
// Порядок (каждый шаг проверяется, сбой до метки ничего не меняет):
//   1. служба останавливает агентов, сама выходит; останавливаются таймеры и веб-панель;
//   2. копия в Liver\data и сверка: те же файлы, размеры и SHA-256;
//   3. решения службы (кто должен работать) возвращаются как были до остановки;
//   4. прежние папки уезжают в Liver\data\panel\старые-данные-<дата>: внутри каталога
//      консоли, закрытого агентам (там 2FA и токены). Не удаляются: это решение владельца;
//   5. метка Liver\data\liver-data.json — с этого момента панель берёт данные из Liver
//      (console-core/paths.mjs);
//   6. служба и веб-панель поднимаются, служба запускает агентов, которые работали.
// Сбой на любом шаге до метки — прежние папки на месте, служба поднимается как была. Процесс
// убит или пропало питание — остаётся Liver\data\liver-move.pending.json, и следующий запуск
// панели (web-panel/open.mjs, recoverMove в move-to-projects.mjs → recoverLiverMove) или
// повтор переезда возвращает всё назад либо, если не хватало только метки, ставит её.
//
//   node install/move-to-liver.mjs plan          — что и куда, сколько места; ничего не меняет
//   node install/move-to-liver.mjs run [--detach] — переезд; --detach: отдельным процессом с
//                                                  журналом (агент, запустивший его, тоже
//                                                  остановится)
//   node install/move-to-liver.mjs rollback      — вернуть прежние места

import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync, cpSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync,
  readlinkSync, readSync, renameSync, rmdirSync, rmSync, writeFileSync,
} from "node:fs";
import { uptime } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { loadConfig } from "../console-core/config.mjs";
import { windowsProgram } from "../console-core/platform/exec-search.mjs"; // и не искать программы в текущей папке
import { pidAlive, processInfoFromPs } from "../console-core/platform/processes.mjs";
import { windowsPowerShellEnv } from "../console-core/winps.mjs";
import { clearStopMark, writeStopMark } from "../console-core/panel-stop-mark.mjs";
import { engineIdOf } from "../console-core/engines.mjs";
import { withFileLock } from "../console-core/file-lock.mjs";
import { readJsonRequired, retryTransient, writeFileAtomic } from "../console-core/fsutil.mjs";
import { unregisteredAgentDirs } from "../console-core/isolation.mjs";
import { hasLegacyData, LIVER_MARKER, consoleHome, secretaryRoot, legacyDataDirs, liverDataRoot, liverDataTarget, liverDirs, stateDirOrProblem } from "../console-core/paths.mjs";
import { liverMoveFile } from "../console-core/move-pending.mjs";
import { undoJournal } from "../console-core/undo-journal.mjs";

const OVERRIDES = ["AGENT_CONSOLE_HOME", "AGENT_CONSOLE_CLAUDE_CHANNELS", "AGENT_CONSOLE_CODEX_CHANNELS", "AGENT_CONSOLE_SECRETARY_HOME"];

/** Что переезжает: [{part, from, to}], и почему нельзя (пусто — можно). */
export function planMove({ env = process.env, config = null } = {}) {
  const problems = [];
  for (const name of OVERRIDES) if (String(env[name] ?? "").trim()) problems.push(`задана ${name}: переезд только для мест по умолчанию`);
  if (liverDataRoot(env)) problems.push(`данные уже в ${liverDataTarget(env)} (есть ${LIVER_MARKER})`);
  const legacy = legacyDataDirs(env);
  const target = liverDirs(liverDataTarget(env));
  const cfg = config ?? loadConfig(join(legacy.panel, "config.json")) ?? { agents: [] };
  const moves = [];
  if (existsSync(legacy.panel)) moves.push({ part: "panel", from: legacy.panel, to: target.panel });
  else problems.push(`нет ${legacy.panel}: переносить нечего`);
  for (const agent of cfg.agents ?? []) {
    const engine = engineIdOf(agent);   // неизвестный движок — отказ, а не папка Claude
    const from = join(legacy[engine], agent.id);
    if (existsSync(from)) moves.push({ part: engine, id: agent.id, from, to: join(target[engine], agent.id) });
  }
  // Агенты Codex старой схемы (вне реестра, со своим agent.json) переезжают тоже: иначе панель
  // перестала бы их видеть, а их agent.json и access.json — закрывать от агентов.
  for (const o of unregisteredAgentDirs({ agents: cfg.agents ?? [] }, env).filter((x) => x.kind === "outside-codex")) {
    const id = basename(o.dir);
    if (!moves.some((m) => m.part === "codex" && m.id === id)) moves.push({ part: "codex", id, from: o.dir, to: join(target.codex, id) });
  }
  if (existsSync(legacy.secretary)) moves.push({ part: "secretary", from: legacy.secretary, to: target.secretary });
  for (const m of moves) if (existsSync(m.to)) problems.push(`${m.to} уже есть`);
  return { moves, problems, root: liverDataTarget(env) };
}

// --- обход и сверка ------------------------------------------------------------------

/** Список файлов: относительный путь → {type, size, link}. Ссылки не раскрываются. */
function listTree(root) {
  const out = new Map();
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      const st = lstatSync(path);
      const rel = relative(root, path);
      if (st.isSymbolicLink()) out.set(rel, { type: "link", link: readlinkSync(path) });
      else if (st.isDirectory()) { out.set(rel, { type: "dir" }); walk(path); }
      else out.set(rel, { type: "file", size: st.size });
    }
  };
  walk(root);
  return out;
}

function sha256(path) {
  const hash = createHash("sha256");
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.allocUnsafe(1 << 20);
    for (let n; (n = readSync(fd, buf, 0, buf.length, null)) > 0;) hash.update(buf.subarray(0, n));
  } finally { closeSync(fd); }
  return hash.digest("hex");
}

/** Расхождения копии с оригиналом (пусто — совпали): состав, размеры, ссылки, SHA-256. */
export function compareTrees(from, to) {
  const a = listTree(from);
  const b = listTree(to);
  const diff = [];
  for (const [rel, item] of a) {
    const other = b.get(rel);
    if (!other) { diff.push(`нет в копии: ${rel}`); continue; }
    if (other.type !== item.type) diff.push(`другой тип: ${rel}`);
    else if (item.type === "link" && other.link !== item.link) diff.push(`другая ссылка: ${rel}`);
    else if (item.type === "file" && (other.size !== item.size || sha256(join(from, rel)) !== sha256(join(to, rel)))) diff.push(`другое содержимое: ${rel}`);
  }
  for (const rel of b.keys()) if (!a.has(rel)) diff.push(`лишнее в копии: ${rel}`);
  return diff;
}

const stamp = (now) => new Date(now).toISOString().slice(0, 16).replace(/[T:]/g, "-");

// --- незавершённый переезд ------------------------------------------------------------

/**
 * Идёт ли ещё переезд из записи { pid, at }. Запись старше загрузки системы — процесса нет,
 * даже если его номер достался другому (минута — на поправку часов).
 */
export function moverAlive({ pid, at }, { isAlive = pidAlive, now = Date.now(), upSeconds = uptime() } = {}) {
  if (Date.parse(at) < now - upSeconds * 1000 - 60_000) return false;
  return isAlive(pid);
}

const markerText = ({ moves, oldRoot, now }) => `${JSON.stringify({ version: 1, movedAt: new Date(now).toISOString(), old: oldRoot, moves }, null, 2)}\n`;
/** Каталог консоли — последним: внутри его копии лежит папка для прежних данных. */
const panelLast = (moves) => [...moves.filter((m) => m.part !== "panel"), ...moves.filter((m) => m.part === "panel")];

/** Вернуть папку: занятую на миг (антивирус) ждём. */
export function renameBack(from, to) {
  mkdirSync(dirname(to), { recursive: true });
  retryTransient(() => renameSync(from, to), { attempts: 10, stepMs: 30 });
}

/** Код ошибки «замок переездов занят». */
export const MOVE_BUSY = "move-busy";

/**
 * Убрать копию to папки from, не потеряв того, чего в from нет: одинаковые файлы удаляются,
 * отличия (в копии успели поработать) откладываются в aside. → отложено ли что-то. Одинаковые —
 * по содержимому, а не по времени: правка того же размера сразу после копирования времени файла
 * может и не сдвинуть, а удалённое не вернуть.
 */
function discardCopy(from, to, aside) {
  const same = (a, b) => {
    const one = lstatSync(a, { throwIfNoEntry: false });
    const two = lstatSync(b);
    if (!one) return false;
    if (two.isSymbolicLink()) return one.isSymbolicLink() && readlinkSync(a) === readlinkSync(b);
    if (!one.isFile() || !two.isFile() || one.size !== two.size) return false;
    return sha256(a) === sha256(b);
  };
  /** Пуста ли папка после чистки. */
  const clean = (rel) => {
    const dir = join(to, rel);
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const at = join(rel, entry.name);
      if (entry.isDirectory()) { if (clean(at)) rmdirSync(join(to, at)); }
      else if (same(join(from, at), join(to, at))) rmSync(join(to, at), { force: true });
    }
    return !readdirSync(dir).length;
  };
  if (!existsSync(to)) return false;
  if (clean("")) { rmdirSync(to); return false; }
  renameBack(to, aside);
  return true;
}

/**
 * fn() под замком переездов — одним на переезд данных сюда и на раскладку по проектам
 * (move-to-projects.mjs): возврат оборванного переезда и заявка на новый идут по одному. Второй
 * запуск панели ждёт первый, а не открывает страницу поверх полувозвращённых папок. Срок
 * замка — с запасом на удаление копий; упавшего владельца узнают раньше, по смерти процесса.
 */
export function withMoveLock(env, fn, { waitMs = 60_000 } = {}) {
  return withFileLock(join(liverDataRoot(env) ?? liverDataTarget(env), "move.lock"), fn, {
    timeoutMs: waitMs, staleMs: 60 * 60_000, busy: () => Object.assign(new Error("переезд данных уже заканчивает другой запуск панели"), { code: MOVE_BUSY }),
  });
}

export const liverMovePending = (env) => existsSync(liverMoveFile(env));
/** Оборванный переезд данных — закончить, если он есть (endLiverMove). → сделано ли что-то. */
export function recoverLiverMove(options = {}) {
  const { env = process.env } = options;
  return liverMovePending(env) && withMoveLock(env, () => endLiverMove(options), options);
}

/**
 * Под withMoveLock. Отложены все прежние папки (каталог консоли — последний) и на их месте
 * ничего — копии сверены, не хватало метки: она ставится. Иначе назад, и если не вернулся
 * один каталог консоли тоже: агенты уже на прежних местах, а вперёд пошли бы их копии, и токены
 * остались бы в двух местах. Отложенные папки возвращаются, копии убираются — только те, чья
 * папка на прежнем месте: внутри копии каталога консоли лежат отложенные. В копии могли
 * поработать (агент, запущенный мимо панели, панель прежней версии): отличия не удаляются, а
 * откладываются в каталог консоли, закрытый агентам (discardCopy). Не вернулась папка —
 * исключение, запись остаётся для следующего запуска, а панель до того не поднимается.
 */
export function endLiverMove({ env = process.env, log = () => {}, now = Date.now() } = {}) {
  const root = liverDataTarget(env);
  if (!liverMovePending(env)) return false;
  const pending = readJsonRequired(liverMoveFile(env));
  if (pending.pid !== process.pid && moverAlive(pending)) return false;
  const { moves, oldRoot } = pending;
  if (existsSync(join(root, LIVER_MARKER))) { rmSync(liverMoveFile(env), { force: true }); return true; }
  // Каталог консоли с одной папкой run (сокеты мостов) — не данные.
  const atPlace = (m) => (m.part === "panel" ? hasLegacyData(env) : existsSync(m.from));
  if (moves.every((m) => existsSync(m.old) && !atPlace(m))) {
    writeFileAtomic(join(root, LIVER_MARKER), markerText({ moves, oldRoot, now: Date.parse(pending.at) }));
    rmSync(liverMoveFile(env), { force: true });
    log("оборванный переезд доведён до конца: панель берёт данные из Liver");
    return true;
  }
  for (const m of panelLast(moves).reverse()) {
    if (!existsSync(m.old)) continue;
    // Пока переезд был оборван, на прежнем месте завели папку: настоящая — отложенная.
    if (existsSync(m.from)) renameBack(m.from, `${m.from}.после-сбоя-${now}`);
    renameBack(m.old, m.from);
  }
  // Отличия копий — в тот каталог консоли, с которого теперь поднимется панель.
  const panel = moves.find((m) => m.part === "panel"); // есть всегда: без него planMove отказывает
  const asides = join(atPlace(panel) ? panel.from : panel.to, `копии-после-сбоя-${stamp(now)}`);
  for (const m of moves) {
    // Прежней папки нет и среди отложенных — её убрали руками: копия осталась единственной.
    if (atPlace(m)) {
      const aside = join(asides, m.part, ...(m.id ? [m.id] : []));
      if (discardCopy(m.from, m.to, aside)) log(`в копии ${m.to} было то, чего нет в ${m.from}: отложено в ${aside}`);
    } else log(`ВНИМАНИЕ: ${m.from} нет на месте, копия оставлена: ${m.to}`);
  }
  rmSync(liverMoveFile(env), { force: true });
  log("оборванный переезд отменён: данные на прежних местах");
  return true;
}

/**
 * Копия, сверка, прежние папки — в Liver\data\panel\старые-данные-<дата>, потом метка. Службу
 * не трогает: её останавливает и поднимает run(). keep(dirs) — после сверки (dirs — места в
 * Liver: panel, claude, codex, secretary): вернуть в копию то, что поменяла остановка службы.
 *
 * Прежние папки — внутри каталога консоли, а не рядом: там 2FA, токены и списки доступа, а
 * каталог консоли закрыт всем агентам. Метка ставится последней: не отложилась хоть одна
 * прежняя папка (занята) или не записалась метка — отложенные возвращаются, копия удаляется,
 * всё как было. Вернулось не всё — копии остаются (прежние папки внутри одной из них), у ошибки
 * stranded: что вернёт следующий запуск панели (recoverLiverMove).
 */
export function moveData({ env = process.env, config = null, now = Date.now(), log = () => {}, keep = () => {} } = {}) {
  const root = liverDataTarget(env);
  const dirs = liverDirs(root);
  const oldRoot = join(dirs.panel, `старые-данные-${stamp(now)}`);
  const note = (pid, moves) => writeFileAtomic(liverMoveFile(env), `${JSON.stringify({ pid, at: new Date().toISOString(), oldRoot, moves })}\n`);
  const moves = withMoveLock(env, () => {
    endLiverMove({ env, log, now });
    if (liverMovePending(env)) throw new Error("переезд данных уже идёт");
    const plan = planMove({ env, config });
    if (plan.problems.length) throw new Error(plan.problems.join("; "));
    for (const m of plan.moves) m.old = join(oldRoot, m.part, ...(m.id ? [m.id] : []));
    note(process.pid, plan.moves);
    return plan.moves;
  });
  const made = [];
  const journal = undoJournal();
  try {
    for (const m of moves) {
      log(`копирую ${m.from} → ${m.to}`);
      mkdirSync(dirname(m.to), { recursive: true });
      made.push(m.to);
      cpSync(m.from, m.to, { recursive: true, preserveTimestamps: true, errorOnExist: true, force: false, verbatimSymlinks: true });
      const diff = compareTrees(m.from, m.to);
      if (diff.length) throw new Error(`копия ${m.to} не совпала: ${diff.slice(0, 5).join("; ")}${diff.length > 5 ? ` и ещё ${diff.length - 5}` : ""}`);
    }
    keep(dirs);
    for (const m of panelLast(moves)) {
      try { journal.rename(m.from, m.old); } catch (error) { throw new Error(`${m.from} не отложить (${error.code ?? error.message}): занят?`); }
    }
    writeFileAtomic(join(root, LIVER_MARKER), markerText({ moves, oldRoot, now }));
  } catch (error) {
    const stranded = journal.rollback();
    for (const { what, error: e } of stranded) log(`ВНИМАНИЕ: ${what} не вернулся на место: ${e.message}`);
    if (stranded.length) {
      // Процесс переезда ещё жив, но сам больше ничего не сделает: pid 0 — вернуть может любой.
      try { note(0, moves); } catch (e) { log(`запись о незавершённом переезде не обновлена: ${e.message}`); }
      throw Object.assign(error, { stranded: stranded.map(({ what }) => what) });
    }
    for (const dir of made.reverse()) rmSync(dir, { recursive: true, force: true });
    rmSync(liverMoveFile(env), { force: true });
    throw error;
  }
  rmSync(liverMoveFile(env), { force: true });
  log(`метка ${join(root, LIVER_MARKER)}: панель берёт данные из Liver`);
  return { root, oldRoot, moves };
}

/**
 * Назад, с нынешними данными: папки из Liver\data уезжают на прежние места (сессии, списки
 * доступа, 2FA — всё, что изменилось после переезда, сохраняется). Служба должна быть
 * остановлена. Метка снимается первой: с этого момента панель смотрит в прежние места.
 */
export function rollbackData({ env = process.env, now = Date.now(), log = () => {}, serviceRunning = false } = {}) {
  const root = liverDataRoot(env);
  if (!root) throw new Error("данные не в Liver: возвращать нечего");
  if (serviceRunning) throw new Error("служба работает: сначала остановите панель");
  const marker = JSON.parse(readFileSync(join(root, LIVER_MARKER), "utf8"));
  if (marker.layout) throw new Error("агенты разложены по проектам: сначала node install/move-to-projects.mjs rollback");
  const moves = marker.moves ?? [];
  const busy = moves.filter((m) => existsSync(m.from)).map((m) => m.from);
  if (busy.length) throw new Error(`на прежних местах уже что-то есть: ${busy.join(", ")}`);
  renameSync(join(root, LIVER_MARKER), join(root, `liver-data.отменено-${stamp(now)}.json`));
  const failed = [];
  // Каталог консоли — первым: в нём отложенные прежние данные, они уедут вместе с ним.
  for (const m of [...moves.filter((x) => x.part === "panel"), ...moves.filter((x) => x.part !== "panel")]) {
    try { mkdirSync(dirname(m.from), { recursive: true }); renameSync(m.to, m.from); log(`вернул ${m.from}`); } catch (error) { failed.push(`${m.to} → ${m.from} (${error.code ?? error.message})`); }
  }
  if (failed.length) throw new Error(`не вернулись (перенесите вручную, служба смотрит в прежние места): ${failed.join("; ")}`);
  return { moves };
}

// --- служба --------------------------------------------------------------------------

/**
 * Ошибка переезда с кодом: страница «Место на диске» показывает её простыми словами на
 * языке панели (disk.layout.fail.<код>), журнал — сообщением.
 */
export class MoveError extends Error {
  constructor(code, params, message) {
    super(message);
    this.code = code;
    this.params = params;
  }
}

const pause = (ms) => new Promise((r) => setTimeout(r, ms));
/** Сколько ждать ответа службы на quit agents. Служба сама укладывается в ~45 с (agent-quit.ps1, service.mjs). */
export const QUIT_WAIT_MS = 120_000;
/** Сколько после неудачной остановки ждать, пока прежняя служба выйдет по уже отправленной quit. */
const SUPERVISOR_EXIT_WAIT_MS = 60_000;

/**
 * Под проверкой (node --test) без своего AGENT_CONSOLE_HOME настоящие остановка и подъём
 * тронули бы панель, службу и агентов машины, на которой идёт проверка: отказ.
 */
export function refuseLiveUnderTest(env, what) {
  if (process.env.NODE_TEST_CONTEXT && !String(env?.AGENT_CONSOLE_HOME ?? "").trim()) {
    throw new Error(`${what}: под проверкой без AGENT_CONSOLE_HOME — это тронуло бы настоящую панель; подставьте песочницу или подмену`);
  }
}

/**
 * Остановить службу с агентами и таймеры; веб-панель — тоже, если stopPanel (переезд по
 * проектам гасит её позже, перед самими папками: до того страница показывает ход).
 * saved получает решения службы (decisions, stoppedSecretaries) и снимок агентов до
 * остановки (before: кто был запущен — по нему restoreRunning поднимает их снова).
 * progress({ done, total, waiting }) — пока служба останавливает агентов: сколько
 * остановилось и кого ещё ждём (по именам). Сбой — MoveError с кодом.
 */
export async function stopEverything(env, log, saved, options = {}) {
  refuseLiveUnderTest(env, "остановка службы");
  const restoreMarks = await rememberStopMarks(env, log);
  // Сбой остановки — тоже: часть агентов служба уже успела отметить.
  try { await stopServiceAndPanel(env, log, saved, options); } finally { restoreMarks(); }
}

/**
 * Отметки «остановлен человеком» у агентов Claude и Codex: остановку для переезда или удаления человек о них
 * не просил. Возвращает функцию, которая снимает появившиеся с этих пор, — каталоги ещё на прежнем месте.
 */
async function rememberStopMarks(env, log) {
  const { registryOrNull } = await import("../console-core/move-progress.mjs");
  const { clearStopped, stoppedAt } = await import("../console-core/operator-stop.mjs");
  let agents = [];
  try { agents = (registryOrNull(env)?.agents ?? []).map((agent) => ({ id: agent.id, stateDir: stateDirOrProblem(agent, env).stateDir })).filter((agent) => agent.stateDir && stoppedAt(agent) === null); }
  catch (error) { log(`отметки «остановлен» не прочитаны: ${error.message}`); } // остановке это не помеха
  return () => {
    for (const agent of agents) {
      try { clearStopped(agent); } catch (error) { log(`${agent.id}: отметка «остановлен» не снята: ${error.message}`); }
    }
  };
}

async function stopServiceAndPanel(env, log, saved, { stopPanel = true, progress = () => {}, quitWaitMs = QUIT_WAIT_MS, exitWaitMs = SUPERVISOR_EXIT_WAIT_MS, isAlive = pidAlive, stepMs = 500, settleMs = 3000 }) {
  const { commandsDir, enqueueCommand, readCommandResult, readFleetStatus } = await import("../console-core/agent-status.mjs");
  const { stopDaemon } = await import("../console-core/timers.mjs");
  // Нынешние места (до переезда данных — прежние, после — Liver).
  const legacy = { panel: consoleHome(env), secretary: secretaryRoot(env) };
  saved.decisions = existsSync(join(legacy.panel, "service.json")) ? readFileSync(join(legacy.panel, "service.json")) : null;
  // Секретаря остановка ставит метку operator-stop.json в его каталоге: после переезда
  // метки остаются только у тех, кого владелец остановил сам.
  saved.stoppedSecretaries = existsSync(legacy.secretary) ? readdirSync(legacy.secretary).filter((n) => existsSync(join(legacy.secretary, n, "operator-stop.json"))) : [];
  const status = readFleetStatus(env);
  const { agentTitle } = await import("../console-core/move-progress.mjs");
  const { registryOrNull } = await import("../console-core/config.mjs");
  const title = agentTitle(registryOrNull(env));
  saved.before = status.agents.map(({ key, name, pid, state }) => ({ key, name: title(name), pid, state }));
  if (status.reason === "unreadable") throw new MoveError("service-unknown", {}, "снимок службы не читается: работает ли она — неизвестно");
  // Служба жива, но снимок старый или она только поднимается: сказать, что агенты стоят, нельзя.
  if (["stale", "starting"].includes(status.reason)) throw new MoveError("service-unknown", {}, "служба запускается или не отвечает: подождите минуту и повторите");
  if (status.running) {
    // Одной командой, как «Остановить → Всё»: между остановкой и выходом службы сон не
    // разбудит агента на новое сообщение.
    log("служба: quit agents");
    const running = saved.before.filter((a) => a.pid);
    const stillAlive = () => running.filter((a) => isAlive(a.pid));
    const id = enqueueCommand(env, { action: "quit", value: "agents" });
    const supervisorPid = status.supervisor?.pid ?? null;
    saved.supervisorPid = supervisorPid;
    // Остановка не удалась, а quit уже отправлен: прежняя служба выйдет, когда его исполнит.
    // Подниматься до её выхода нельзя — ensureSupervisor увидит «работает», служба уйдёт,
    // и поднимать её будет некому. Команду, которую служба ещё не взяла, переезд забирает
    // назад; взятую — ждёт выхода службы (не дольше exitWaitMs).
    // Отзыв без ответа (quit-no-answer) безопасен, только пока QUIT_WAIT_MS ≥ срока жизни
    // команды у службы — 120 с: MaxAgeSeconds в Read-PanelCommands (panel/agent-status.ps1)
    // и COMMAND_MAX_AGE_MS в console-core/service/commands.mjs. К отзыву не взятая команда уже
    // просрочена: служба, прочитавшая её в тот же миг, отклонит её, а не остановит агентов
    // после того, как переезд откатился. Укоротили ожидание или удлинили срок — отзыв
    // перестаёт быть надёжным.
    const failed = async (error) => {
      let withdrawn = false;
      try { const file = join(commandsDir(env), `${id}.json`); if (existsSync(file)) { rmSync(file); withdrawn = true; } } catch { /* служба взяла её сама */ }
      if (withdrawn) log("служба не взяла остановку: команда отозвана, служба работает дальше");
      else if (isAlive(supervisorPid)) {
        log(`жду, пока прежняя служба выйдет (pid ${supervisorPid}): остановку она уже взяла`);
        for (const deadline = Date.now() + exitWaitMs; isAlive(supervisorPid) && Date.now() < deadline;) await pause(stepMs);
        if (isAlive(supervisorPid)) log(`прежняя служба не вышла за ${Math.round(exitWaitMs / 1000)} с: подъём проверит её ответы`);
      }
      throw error;
    };
    let result = null;
    let lastLine = "";
    for (const deadline = Date.now() + quitWaitMs; !(result = readCommandResult(env, id)) && Date.now() < deadline;) {
      const waiting = stillAlive().map((a) => a.name);
      progress({ done: running.length - waiting.length, total: running.length, waiting });
      const line = `останавливаю агентов: ${running.length - waiting.length} из ${running.length}${waiting.length ? ` — ждём ${waiting.join(", ")}` : ""}`;
      if (line !== lastLine) { log(line); lastLine = line; }
      await pause(stepMs);
    }
    // Агенты, чей процесс ещё жив, — по номерам из снимка до остановки: так их видно и без
    // ответа службы.
    const names = () => stillAlive().map((a) => a.name);
    if (!result) {
      return failed(new MoveError("quit-no-answer", { seconds: Math.round(quitWaitMs / 1000), names: names().join(", ") },
        `служба не ответила на остановку за ${Math.round(quitWaitMs / 1000)} с${names().length ? `; не остановились: ${names().join(", ")}` : ""}`));
    }
    log(`служба ответила: ${result.message}`);
    for (let i = 0; i < 20 && names().length; i++) await pause(stepMs);
    if (!result.ok || names().length) {
      return failed(new MoveError("quit-partial", { names: names().join(", "), message: String(result.message ?? "") },
        `служба остановила не всех: ${result.message}${names().length ? `; работают: ${names().join(", ")}` : ""}`));
    }
    progress({ done: running.length, total: running.length, waiting: [] });
    for (let i = 0; i < 60 && readFleetStatus(env).running; i++) await pause(stepMs);
    if (readFleetStatus(env).running) return failed(new MoveError("service-stayed", {}, "служба не вышла"));
  }
  // Только живой по пульсу: номер из старого файла мог достаться чужому процессу.
  if (stopDaemon(env)) log("таймеры: стоп");
  if (stopPanel) await stopWebPanel(env, log, { settleMs });
}

/** Веб-панель — на всех системах: останься она жить, удаление или
 * переезд шли бы при работающей панели. */
export async function stopWebPanel(env, log, { settleMs = 3000, pids = listenerPids } = {}) {
  refuseLiveUnderTest(env, "остановка веб-панели");
  const { panelSettingsPath, readPanelSettings } = await import("../web-panel/settings.mjs");
  // Настройки создаёт первый запуск панели: нет их — Liver ни разу не открывали, и останавливать нечего.
  if (!existsSync(panelSettingsPath(env))) return;
  const { port } = readPanelSettings(env);
  for (const pid of pids(port)) { log(`веб-панель: стоп (pid ${pid})`); try { process.kill(pid); } catch { /* вышла */ } }
  await pause(settleMs);
}

/** Состояния, в которых агент не запущен: его, если до остановки он работал, поднимает restoreRunning. */
const DOWN_STATES = new Set(["sleeping", "closed", "stopped", "crashed"]);

/**
 * После переезда (удачного или нет) — каждый, кто работал до остановки, работает снова:
 * служба поднимает его командой start. Спавшие остаются спать: это решения службы,
 * их вернул restoreDecisions. Ждёт, пока служба поднимется (waitMs). Итог — { started, failed }.
 *
 * Служба не поднялась, на start никто не ответил или пока шли команды сменился её процесс
 * (прежняя служба исполнила запоздалую остановку и вышла) — служба поднимается снова
 * (ensure — ensureSupervisor), и тем, кто ещё не запущен, start отправляется ещё раз.
 */
export async function restoreRunning(env, before, log, { waitMs = 90_000, stepMs = 1000, resultMs = 20_000, ensure = ensureService } = {}) {
  refuseLiveUnderTest(env, "подъём агентов");
  const { enqueueCommand, readFleetStatus, waitForCommandResult } = await import("../console-core/agent-status.mjs");
  const wanted = (before ?? []).filter((a) => a.pid);
  if (!wanted.length) return { started: [], failed: [] };
  const waitUp = async () => {
    let status = readFleetStatus(env);
    for (const deadline = Date.now() + waitMs; !status.running && Date.now() < deadline; status = readFleetStatus(env)) await pause(stepMs);
    return status;
  };
  const raiseAgain = async (why) => {
    log(`${why}: поднимаю службу снова`);
    try { await ensure(env); } catch (error) { log(`служба не поднялась: ${error.message}`); }
    return waitUp();
  };
  const isDown = (status) => (a) => { const now = status.agents.find((x) => x.key === a.key); return now && !now.pid && DOWN_STATES.has(now.state); };
  let status = await waitUp();
  if (!status.running) status = await raiseAgain(`служба не поднялась за ${Math.round(waitMs / 1000)} с`);
  if (!status.running) {
    log(`служба не поднялась за ${Math.round(waitMs / 1000)} с: агенты не запущены (${wanted.map((a) => a.name).join(", ")})`);
    return { started: [], failed: wanted.map((a) => a.name) };
  }
  const ok = new Set();
  const refused = new Map();
  let pending = wanted.filter(isDown(status));
  for (let attempt = 0; pending.length; attempt++) {
    const supervisor = status.supervisor?.pid ?? null;
    const answers = await Promise.all(pending.map(async (a) => {
      const id = enqueueCommand(env, { action: "start", target: a.key });
      return [a, await waitForCommandResult(env, id, { timeoutMs: resultMs })];
    }));
    for (const [a, r] of answers) { if (r?.ok) ok.add(a.key); else if (r) refused.set(a.key, `${a.name} (${r.message ?? "нет ответа"})`); }
    const unanswered = answers.filter(([, r]) => !r).map(([a]) => a);
    const now = readFleetStatus(env);
    const changed = !now.running || (now.supervisor?.pid ?? null) !== supervisor;
    if (!unanswered.length && !changed) break;
    if (attempt < 1) status = await raiseAgain(changed ? "служба сменилась или вышла, пока поднимались агенты" : "служба не ответила на запуск агентов");
    if (attempt >= 1 || !status.running) { for (const a of unanswered) refused.set(a.key, `${a.name} (нет ответа)`); break; }
    // Ещё раз — тем, кто не запущен: без ответа и тех, кого запускала вышедшая служба.
    pending = wanted.filter((a) => !refused.has(a.key)).filter(isDown(status));
    for (const a of wanted) { if (pending.includes(a)) ok.delete(a.key); else if (unanswered.includes(a)) ok.add(a.key); }
  }
  const started = wanted.filter((a) => ok.has(a.key)).map((a) => a.name);
  const failed = wanted.filter((a) => refused.has(a.key)).map((a) => refused.get(a.key));
  if (started.length) log(`подняты, как работали до остановки: ${started.join(", ")}`);
  if (failed.length) log(`не поднялись: ${failed.join("; ")}`);
  return { started, failed };
}

/** Поднять службу (console-core/supervisor.mjs): метка переезда к этому времени снята. */
async function ensureService(env) {
  const { ensureSupervisor } = await import("../console-core/supervisor.mjs");
  return ensureSupervisor({ env });
}

/** Номера процессов, слушающих порт панели на этой машине. Программы нет — пустой список. */
export function listenerPids(port, { platform = process.platform, exec = execFileSync, self = process.pid } = {}) {
  const p = Number(port);
  if (!(p > 0 && p < 65536)) return [];
  const fromPs = processInfoFromPs(platform);
  const tries = !fromPs
    ? [[windowsProgram("powershell.exe", { platform }), ["-NoProfile", "-NonInteractive", "-Command", `(Get-NetTCPConnection -LocalPort ${p} -State Listen -ErrorAction SilentlyContinue).OwningProcess`]]]
    : [["lsof", ["-nP", `-iTCP:${p}`, "-sTCP:LISTEN", "-t"]], ["/usr/sbin/lsof", ["-nP", `-iTCP:${p}`, "-sTCP:LISTEN", "-t"]], ["ss", ["-Hltnp", `sport = :${p}`]]];
  for (const [bin, args] of tries) {
    let out;
    try { out = String(exec(bin, args, { encoding: "utf8", timeout: 10_000, windowsHide: true, stdio: ["ignore", "pipe", "ignore"], ...(fromPs ? {} : { env: windowsPowerShellEnv() }) })); }
    catch (error) { if (error?.code === "ENOENT") continue; out = String(error?.stdout ?? ""); }
    // ss: users:(("node",pid=123,fd=21)); lsof и PowerShell — номер в строке.
    const pids = bin === "ss" ? [...out.matchAll(/pid=(\d+)/g)].map((m) => Number(m[1])) : out.split(/\s+/).map(Number);
    return [...new Set(pids.filter((n) => Number.isInteger(n) && n > 0 && n !== self))];
  }
  return [];
}

/**
 * На время переезда — метка «панель остановлена нарочно» (console-core/panel-stop-mark.mjs):
 * программа Liver не поднимет сервер и службу на прежних путях, open.mjs откажется. Возвращает
 * снятие метки — до startEverything, и при сбое тоже. Умер процесс переезда — метка не действует.
 */
export async function holdPanelStopped(env, { dir, settings } = {}) {
  let port = null;
  try {
    const read = settings ?? (await import("../web-panel/settings.mjs")).readPanelSettings;
    port = read(env).port;
    writeStopMark(port, "move", { dir });
  } catch { port = null; }
  return () => { if (port) { try { clearStopMark(port, { dir, reason: "move" }); } catch { /* уже нет */ } } };
}

export async function startEverything(log, open = fileURLToPath(new URL("../web-panel/open.mjs", import.meta.url))) {
  refuseLiveUnderTest(process.env, "подъём панели");
  // Новый процесс: paths.mjs уже видит метку, служба и панель поднимаются на Liver\data.
  log("поднимаю веб-панель и службу");
  await new Promise((resolveRun, reject) => {
    // Переезд обычно запускает агент: его переменные (сессия Claude, Telegram, доступ) панели
    // и запущенным ею агентам не передаются.
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(CLAUDE|ANTHROPIC|TELEGRAM_|CODEX_TELEGRAM|AGENT_CONSOLE_(AGENT_ID|PROJECT_ID|CHAT_|COMPUTER_|VOICE_)|AGENT_PROJECT_)/i.test(name)));
    const child = spawn(process.execPath, [open, "--no-browser"], { stdio: "ignore", windowsHide: true, env });
    child.on("exit", (code) => (code === 0 ? resolveRun() : reject(new Error(`open.mjs вышел с кодом ${code}`))));
    child.on("error", reject);
  });
}

/** Решения службы — как до остановки: кто должен работать и какие секретари остановлены. */
export function restoreDecisions(dirs, decisions, stoppedSecretaries) {
  if (decisions) writeFileSync(join(dirs.panel, "service.json"), decisions);
  if (!existsSync(dirs.secretary)) return;
  for (const name of readdirSync(dirs.secretary)) {
    if (!stoppedSecretaries.includes(name)) rmSync(join(dirs.secretary, name, "operator-stop.json"), { force: true });
  }
}

export async function run({ env = process.env, log = console.log } = {}) {
  recoverLiverMove({ env, log });
  const { problems } = planMove({ env });
  if (problems.length) throw new Error(problems.join("; "));
  const saved = { decisions: null, stoppedSecretaries: [], before: [] };
  const release = await holdPanelStopped(env);
  let result;
  try {
    await stopEverything(env, log, saved);
    result = moveData({ env, log, keep: (dirs) => restoreDecisions(dirs, saved.decisions, saved.stoppedSecretaries) });
  } catch (error) {
    log(error.stranded
      ? `переезд не удался: ${error.message}. Не вернулись на место: ${error.stranded.join(", ")} — их вернёт следующий запуск панели`
      : `переезд не удался, данные остались на прежних местах: ${error.message}`);
    try { restoreDecisions(legacyDataDirs(env), saved.decisions, saved.stoppedSecretaries); } catch (e) { log(`решения службы не вернулись: ${e.message}`); }
    release();
    await startEverything(log).catch((e) => log(`панель не поднялась: ${e.message}`));
    await restoreRunning(env, saved.before, log).catch((e) => log(`агенты не поднялись: ${e.message}`));
    throw error;
  }
  release();
  await startEverything(log);
  await restoreRunning(env, saved.before, log).catch((e) => log(`агенты не поднялись: ${e.message}`));
  log(`готово: данные в ${result.root}; прежние папки — в ${result.oldRoot}`);
  return result;
}

// --- командная строка ----------------------------------------------------------------

function bytes(path) {
  let total = 0;
  for (const item of listTree(path).values()) if (item.type === "file") total += item.size;
  return total;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [command = "plan", ...flags] = process.argv.slice(2);
  try {
    if (command === "plan") {
      const { moves, problems, root } = planMove();
      console.log(`Куда: ${root}`);
      for (const m of moves) console.log(`  ${m.from} → ${m.to} (${(bytes(m.from) / 2 ** 20).toFixed(1)} МБ)`);
      for (const p of problems) console.log(`  нельзя: ${p}`);
      process.exit(problems.length ? 1 : 0);
    } else if (command === "run" && flags.includes("--detach")) {
      const logFile = join(dirname(liverDataTarget()), "переезд.log");
      mkdirSync(dirname(logFile), { recursive: true });
      const fd = openSync(logFile, "a");
      const child = spawn(process.execPath, [fileURLToPath(import.meta.url), "run"], { detached: true, stdio: ["ignore", fd, fd], windowsHide: true });
      child.unref();
      console.log(`Переезд идёт отдельным процессом (pid ${child.pid}), журнал: ${logFile}`);
    } else if (command === "run") {
      const log = (line) => console.log(`[${new Date().toISOString()}] ${line}`);
      await run({ log });
    } else if (command === "rollback") {
      const { readFleetStatus } = await import("../console-core/agent-status.mjs");
      rollbackData({ log: console.log, serviceRunning: readFleetStatus().running });
      console.log("Вернул прежние места. Перезапустите панель.");
    } else {
      console.error("node install/move-to-liver.mjs plan | run [--detach] | rollback");
      process.exit(2);
    }
  } catch (error) {
    console.error(`[${new Date().toISOString()}] ошибка: ${error.message}`);
    process.exit(1);
  }
}
