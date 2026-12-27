// Переезд данных в папку Liver (просьба владельца 02.12.2026: «одна общая папка, внутри
// код приложения и данные приложения», без скрытых кешей по профилю).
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
// Сбой на любом шаге до метки — прежние папки на месте, служба поднимается как была.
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
  readlinkSync, readSync, renameSync, rmSync, writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { loadConfig } from "../console-core/config.mjs";
import { clearStopMark, writeStopMark } from "../console-core/panel-stop-mark.mjs";
import { engineIdOf } from "../console-core/engines.mjs";
import { unregisteredAgentDirs } from "../console-core/isolation.mjs";
import { LIVER_MARKER, consoleHome, secretaryRoot, legacyDataDirs, liverDataRoot, liverDataTarget, liverDirs } from "../console-core/paths.mjs";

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
export function listTree(root) {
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

/**
 * Копия, сверка, прежние папки — в Liver\data\panel\старые-данные-<дата>, потом метка. Службу
 * не трогает: её останавливает и поднимает run(). keep(dirs) — после сверки (dirs — места в
 * Liver: panel, claude, codex, secretary): вернуть в копию то, что поменяла остановка службы.
 *
 * Прежние папки — внутри каталога консоли, а не рядом: там 2FA, токены и списки доступа, а
 * каталог консоли закрыт всем агентам. Метка ставится последней: не отложилась хоть одна
 * прежняя папка (занята) — отложенные возвращаются, копия удаляется, всё как было.
 */
export function moveData({ env = process.env, config = null, now = Date.now(), log = () => {}, keep = () => {} } = {}) {
  const { moves, problems, root } = planMove({ env, config });
  if (problems.length) throw new Error(problems.join("; "));
  const dirs = liverDirs(root);
  const oldRoot = join(dirs.panel, `старые-данные-${stamp(now)}`);
  const made = [];
  const aside = [];
  try {
    for (const m of moves) {
      log(`копирую ${m.from} → ${m.to}`);
      mkdirSync(dirname(m.to), { recursive: true });
      cpSync(m.from, m.to, { recursive: true, preserveTimestamps: true, errorOnExist: true, force: false, verbatimSymlinks: true });
      made.push(m.to);
      const diff = compareTrees(m.from, m.to);
      if (diff.length) throw new Error(`копия ${m.to} не совпала: ${diff.slice(0, 5).join("; ")}${diff.length > 5 ? ` и ещё ${diff.length - 5}` : ""}`);
    }
    keep(dirs);
    // Каталог консоли откладывается последним: его копия уже в Liver, а внутри неё и
    // лежит папка для прежних данных.
    for (const m of [...moves.filter((x) => x.part !== "panel"), ...moves.filter((x) => x.part === "panel")]) {
      const dest = join(oldRoot, m.part, ...(m.id ? [m.id] : []));
      mkdirSync(dirname(dest), { recursive: true });
      try { renameSync(m.from, dest); } catch (error) { throw new Error(`${m.from} не отложить (${error.code ?? error.message}): занят?`); }
      aside.push([dest, m.from]);
      m.old = dest;
    }
  } catch (error) {
    for (const [dest, from] of aside.reverse()) { try { renameSync(dest, from); } catch (e) { log(`ВНИМАНИЕ: ${dest} не вернулся в ${from}: ${e.message}`); } }
    for (const dir of made.reverse()) rmSync(dir, { recursive: true, force: true });
    throw error;
  }
  writeFileSync(join(root, LIVER_MARKER), `${JSON.stringify({ version: 1, movedAt: new Date(now).toISOString(), old: oldRoot, moves }, null, 2)}\n`);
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

const processAlive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === "EPERM"; }
};
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
/** Сколько ждать ответа службы на quit agents. Служба сама укладывается в ~45 с (agent-quit.ps1, service.mjs). */
export const QUIT_WAIT_MS = 120_000;

/**
 * Остановить службу с агентами и таймеры; веб-панель — тоже, если stopPanel (переезд по
 * проектам гасит её позже, перед самими папками: до того страница показывает ход).
 * saved получает решения службы (decisions, stoppedSecretaries) и снимок агентов до
 * остановки (before: кто был запущен — по нему restoreRunning поднимает их снова).
 * progress({ done, total, waiting }) — пока служба останавливает агентов: сколько
 * остановилось и кого ещё ждём (по именам). Сбой — MoveError с кодом.
 */
export async function stopEverything(env, log, saved, { stopPanel = true, progress = () => {}, quitWaitMs = QUIT_WAIT_MS, isAlive = processAlive, stepMs = 500, settleMs = 3000 } = {}) {
  const { enqueueCommand, readCommandResult, readFleetStatus } = await import("../console-core/agent-status.mjs");
  const { stopDaemon } = await import("../console-core/timers.mjs");
  // Нынешние места (до переезда данных — прежние, после — Liver).
  const legacy = { panel: consoleHome(env), secretary: secretaryRoot(env) };
  saved.decisions = existsSync(join(legacy.panel, "service.json")) ? readFileSync(join(legacy.panel, "service.json")) : null;
  // Секретаря остановка ставит метку operator-stop.json в его каталоге: после переезда
  // метки остаются только у тех, кого владелец остановил сам.
  saved.stoppedSecretaries = existsSync(legacy.secretary) ? readdirSync(legacy.secretary).filter((n) => existsSync(join(legacy.secretary, n, "operator-stop.json"))) : [];
  const status = readFleetStatus(env);
  const { agentTitle, registryOrNull } = await import("../console-core/move-progress.mjs");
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
      throw new MoveError("quit-no-answer", { seconds: Math.round(quitWaitMs / 1000), names: names().join(", ") },
        `служба не ответила на остановку за ${Math.round(quitWaitMs / 1000)} с${names().length ? `; не остановились: ${names().join(", ")}` : ""}`);
    }
    log(`служба ответила: ${result.message}`);
    for (let i = 0; i < 20 && names().length; i++) await pause(stepMs);
    if (!result.ok || names().length) {
      throw new MoveError("quit-partial", { names: names().join(", "), message: String(result.message ?? "") },
        `служба остановила не всех: ${result.message}${names().length ? `; работают: ${names().join(", ")}` : ""}`);
    }
    progress({ done: running.length, total: running.length, waiting: [] });
    for (let i = 0; i < 60 && readFleetStatus(env).running; i++) await pause(stepMs);
    if (readFleetStatus(env).running) throw new MoveError("service-stayed", {}, "служба не вышла");
  }
  // Только живой по пульсу: номер из старого файла мог достаться чужому процессу.
  if (stopDaemon(env)) log("таймеры: стоп");
  if (stopPanel) await stopWebPanel(env, log, { settleMs });
}

/** Веб-панель — на всех системах: на macOS и Linux она оставалась жить, и удаление или
 * переезд шли при работающей панели (16.12.2026, аудит систем). */
export async function stopWebPanel(env, log, { settleMs = 3000, pids = listenerPids } = {}) {
  const { readPanelSettings } = await import("../web-panel/settings.mjs");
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
 */
export async function restoreRunning(env, before, log, { waitMs = 90_000, stepMs = 1000, resultMs = 20_000 } = {}) {
  const { enqueueCommand, readFleetStatus, waitForCommandResult } = await import("../console-core/agent-status.mjs");
  const wanted = (before ?? []).filter((a) => a.pid);
  if (!wanted.length) return { started: [], failed: [] };
  let status = readFleetStatus(env);
  for (const deadline = Date.now() + waitMs; !status.running && Date.now() < deadline; status = readFleetStatus(env)) await pause(stepMs);
  if (!status.running) {
    log(`служба не поднялась за ${Math.round(waitMs / 1000)} с: агенты не запущены (${wanted.map((a) => a.name).join(", ")})`);
    return { started: [], failed: wanted.map((a) => a.name) };
  }
  const down = wanted.filter((a) => { const now = status.agents.find((x) => x.key === a.key); return now && !now.pid && DOWN_STATES.has(now.state); });
  const answers = await Promise.all(down.map(async (a) => {
    const id = enqueueCommand(env, { action: "start", target: a.key });
    return [a, await waitForCommandResult(env, id, { timeoutMs: resultMs })];
  }));
  const started = answers.filter(([, r]) => r?.ok).map(([a]) => a.name);
  const failed = answers.filter(([, r]) => !r?.ok).map(([a, r]) => `${a.name} (${r?.message ?? "нет ответа"})`);
  if (started.length) log(`подняты, как работали до остановки: ${started.join(", ")}`);
  if (failed.length) log(`не поднялись: ${failed.join("; ")}`);
  return { started, failed };
}

/** Номера процессов, слушающих порт панели на этой машине. Программы нет — пустой список. */
export function listenerPids(port, { platform = process.platform, exec = execFileSync, self = process.pid } = {}) {
  const p = Number(port);
  if (!(p > 0 && p < 65536)) return [];
  const tries = platform === "win32"
    ? [["powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `(Get-NetTCPConnection -LocalPort ${p} -State Listen -ErrorAction SilentlyContinue).OwningProcess`]]]
    : [["lsof", ["-nP", `-iTCP:${p}`, "-sTCP:LISTEN", "-t"]], ["/usr/sbin/lsof", ["-nP", `-iTCP:${p}`, "-sTCP:LISTEN", "-t"]], ["ss", ["-Hltnp", `sport = :${p}`]]];
  for (const [bin, args] of tries) {
    let out;
    try { out = String(exec(bin, args, { encoding: "utf8", timeout: 10_000, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] })); }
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
  const { problems } = planMove({ env });
  if (problems.length) throw new Error(problems.join("; "));
  const saved = { decisions: null, stoppedSecretaries: [], before: [] };
  const release = await holdPanelStopped(env);
  let result;
  try {
    await stopEverything(env, log, saved);
    result = moveData({ env, log, keep: (dirs) => restoreDecisions(dirs, saved.decisions, saved.stoppedSecretaries) });
  } catch (error) {
    log(`переезд не удался, данные остались на прежних местах: ${error.message}`);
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
