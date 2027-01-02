// Доставка своей оболочки окна (shell/, docs/АРХИТЕКТУРА.md, «Своя оболочка окна»): готовая программа из
// части shell таблицы tools/package-parts.json — в <программа>/runtime/shell/<номер>/. Её кладёт установщик
// (tools/build-package.mjs), обновление — до перехода на новую версию (update.mjs), а у копии, обновлённой
// кодом без этой части, — запуск панели (web-panel/server-window.mjs).
//
// Обновление панели доставка не держит ничем: окно не единственное, и не вышло сейчас — повторит запуск.
//
// Порядок: архив с sha256 из таблицы → временная папка → программа проверяет себя на этом компьютере
// (--check) → одно переименование. Негодная не встаёт; её архив остаётся, чтобы следующая попытка не
// качала его снова. Итог — <номер>.json рядом с папкой: он о программе этого номера на этом компьютере.
// Поставленная папка не меняется: новый номер встаёт рядом, а прежнюю убирает запуск панели, когда она
// никому не нужна.

import { spawn } from "node:child_process";
import { existsSync, readdirSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";

import { download, isNetworkFault } from "./download.mjs";
import { flushDir, flushTree } from "./disk-flush.mjs";
import { tryFileLock } from "./file-lock.mjs";
import { readJsonOrDefault, retryBusy, writeFileAtomic } from "./fsutil.mjs";
import { RUNTIME_DIR } from "./platform/bundled.mjs";
import "./platform/exec-search.mjs"; // не искать программы в текущей папке
import { WEBVIEW_SETUP, assertMicrosoftSigned, installWebview, sweepWebviewFolders, webviewByInstaller, webviewFolder, webviewVersion } from "./platform/webview2.mjs";
import { programRunning, recordsShell, screenKnown, shellName, shellProgramIn, shellProgramsIn } from "./platform/window-shell.mjs";
import { fetchPart, packageParts, partFiles, partTarget, unpack } from "./runtime-parts.mjs";
import { lockOwnerAlive } from "./update-journal.mjs";

const SHELL_HOME = join(RUNTIME_DIR, "shell");
/** Сама программа отвечает не позже 40 с (shell/src/check.rs); дольше — зависла и она. */
const CHECK_TIMEOUT_MS = 60_000;
/** Программа вышла, а её помощники ещё держат вывод: ждать его конца незачем. */
const OUTPUT_GRACE_MS = 1_000;
/** Убитую программу система убирает не сразу, а пока она жива, её файл занят. */
const KILL_WAIT_MS = 10_000;
const OUTPUT_LIMIT = 64 * 1024;
/** Не встал движок страниц — сам снова не раньше: он весит сотни мегабайт. */
const ENGINE_RETRY_MS = 24 * 3600_000;
/** Программа окна весит несколько мегабайт: дольше — это уже не связь. */
const DOWNLOAD_MS = 15 * 60_000;
/** Загрузчик движка весит два мегабайта. */
const ENGINE_DOWNLOAD_MS = 10 * 60_000;
/** Загрузчик прошлого запуска панели ещё ставит движок: сколько его ждать и как часто смотреть. */
const ENGINE_WAIT_MS = 30 * 60_000;
const ENGINE_POLL_MS = 5_000;
const LOCK_STALE_MS = 60_000;
const BUSY_POLL_MS = 100;
const VERSION = /^\d+\.\d+\.\d+$/;
const ARCHIVE = /^liver-shell-.+\.tar\.gz(?:\.part)?$/;

/**
 * Почему окно не готово — коды; слова — settings.window.reason.* словаря. Нет сети (download,
 * engine_download), места или доступа к файлам (no_space, disk), файла в выпуске (absent) — может пройти само.
 * sandbox — система не даёт странице песочницу (Linux), а без неё окно не открывается. window — проверку прошла, а окно не открылось (desktop/handover.mjs).
 */
export const SHELL_REASONS = Object.freeze(["download", "absent", "no_space", "disk", "engine_download", "wrong", "engine", "library", "sandbox", "silent", "start", "window", "failed"]);
const PASSING = new Set(["download", "absent", "no_space", "disk", "engine_download"]);
/** Пройдёт само: повторить позже без человека. */
export const retryLater = (result) => result.state === "busy" || PASSING.has(result.reason);

class Unfit extends Error {
  constructor(reason, detail) { super(String(detail ?? "").slice(0, 600)); this.reason = reason; }
}
const FILE_REASONS = { ENOSPC: "no_space", EDQUOT: "no_space", EACCES: "disk", EPERM: "disk", EBUSY: "disk" };
/** Отказ словом кода; чужое исключение — по коду системы (место, доступ к файлам) или failed. */
const unfit = (error) => ({ state: "failed", reason: error.reason ?? FILE_REASONS[error.code] ?? "failed", detail: String(error.message).slice(0, 600) });

/** Почему не скачалось (DownloadError) — кодом причины: network — не дала сеть, http — отказал сервер. */
function notDownloaded(error, { network, http }) {
  if (error.code === "ABORTED") return error;
  if (["no_space", "disk"].includes(error.reason)) return new Unfit(error.reason, error.message);
  return new Unfit(isNetworkFault(error) ? network : error.reason === "http" ? http : "wrong", error.message);
}

const recordFile = (home, version) => join(home, `${version}.json`);
/** Что известно о программе этого номера или null. */
function recordOf(home, version, platform) {
  const record = readJsonOrDefault(recordFile(home, version));
  return recordsShell(record, platform) ? record : null;
}
function writeRecord(home, version, platform, now, result) {
  const record = { ...result, program: shellName(platform), version, at: new Date(now()).toISOString() };
  writeFileAtomic(recordFile(home, version), `${JSON.stringify(record)}\n`);
  return record;
}

/** Что программа сказала о себе. Ответ — последняя строка stdout: { ok, version, protocol, engine | reason }. */
function judge({ code, stdout, stderr }, { version, protocol }) {
  let reply = null;
  try { reply = JSON.parse(stdout.trim().split(/\r?\n/).pop()); } catch { /* не ответила: скажут код и stderr */ }
  if (reply?.ok === true && code === 0) {
    if (reply.version === version && reply.protocol === protocol) return { state: "ready", engine: String(reply.engine ?? "") };
    throw new Unfit("wrong", `version ${reply.version}, protocol ${reply.protocol}`);
  }
  const reason = String(reply?.reason ?? "");
  if (reason.startsWith("no display")) return { state: "unchecked" }; // экран назван, но его нет: судить не о чем
  if (reason.startsWith("no web engine")) throw new Unfit("engine", reason);
  if (reason.startsWith("no page sandbox")) throw new Unfit("sandbox", reason);
  if (/does not respond|did not open in time/.test(reason)) throw new Unfit("silent", reason);
  if (reason) throw new Unfit("failed", reason);
  const said = stderr.trim();
  throw new Unfit(/error while loading shared libraries/.test(said) ? "library" : "start", said || `exit code ${code}`);
}

/**
 * Годится ли программа на этом компьютере: { state: "ready", engine } или { state: "unchecked" } — экрана нет;
 * не годится — исключение с reason. Срок держится, что бы программа ни делала; отмена — signal. Возвращается,
 * когда программа вышла: её папку сейчас переименуют или сотрут.
 */
export async function checkShell(program, part, { args = ["--check"], timeoutMs = CHECK_TIMEOUT_MS, signal = null } = {}) {
  signal?.throwIfAborted();
  const outcome = await new Promise((done) => {
    const out = { stdout: "", stderr: "" };
    // Не из своей папки: открытую папку Windows не переименует.
    const child = spawn(program, args, { cwd: tmpdir(), windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let grace = null;
    let late = false;
    const finish = (result) => {
      clearTimeout(limit);
      clearTimeout(grace);
      signal?.removeEventListener("abort", stop);
      for (const name of ["stdout", "stderr"]) child[name]?.destroy();
      done({ ...out, late, ...result });
    };
    const stop = () => {
      late = true;
      clearTimeout(limit);
      child.kill("SIGKILL");
      grace = setTimeout(() => { child.unref(); finish({}); }, KILL_WAIT_MS); // не убрать: держит драйвер
    };
    const limit = setTimeout(stop, timeoutMs);
    signal?.addEventListener("abort", stop, { once: true });
    for (const name of ["stdout", "stderr"]) child[name]?.setEncoding("utf8").on("data", (text) => { out[name] = (out[name] + text).slice(-OUTPUT_LIMIT); });
    child.on("error", (error) => finish({ error }));
    child.on("exit", (code, by) => {
      clearTimeout(grace);
      if (late) finish({});
      else grace = setTimeout(() => finish({ code: code ?? by }), OUTPUT_GRACE_MS);
    });
    child.on("close", (code, by) => finish({ code: code ?? by }));
  });
  signal?.throwIfAborted();
  if (outcome.late) throw new Unfit("silent", `no answer in ${timeoutMs / 1000} s`);
  if (outcome.error) throw new Unfit("start", outcome.error.message);
  return judge(outcome, part);
}

/** Переименовать, когда антивирус отпустит только что проверенную программу. */
const renameSoon = (from, to) => retryBusy(() => renameSync(from, to));

/** Убрать временное. Не вышло — не сбой: важнее, чем кончилась сама работа, а остаток сотрёт следующая попытка. */
async function tidy(path) {
  try { await retryBusy(() => rmSync(path, { recursive: true, force: true }), { attempts: 8 }); } catch { /* занято */ }
}

const WEBVIEW = Object.freeze({
  byLiver: webviewByInstaller, version: webviewVersion, folder: webviewFolder, sweep: sweepWebviewFolders, verify: assertMicrosoftSigned, install: installWebview,
});

/**
 * Движок страниц, который ставит Liver (Windows без WebView2): загрузчик Microsoft, его подпись, молча. Не
 * встал — сам пробует снова через сутки (tried): качать сотни мегабайт при каждом запуске не помогло бы. Его
 * загрузчик переживает перезапуск панели: второй рядом не запускается, ждём первого.
 */
async function ensureEngine({ home, platform, tried, fetchImpl, engine, signal, now }) {
  if (!engine.byLiver(platform)) return;
  try { if (await engine.version()) return; } catch { return; } // реестр закрыт: есть ли движок, скажет проверка программы
  if (tried && now() - Date.parse(tried.at) < ENGINE_RETRY_MS) throw Object.assign(new Unfit("engine", tried.detail), { tried });
  const until = now() + ENGINE_WAIT_MS;
  let waited = false;
  while (await engine.sweep(home)) {
    if (now() > until) throw new Unfit("engine", "the previous WebView2 installer is still running");
    waited = true;
    await pause(engine.pollMs ?? ENGINE_POLL_MS, undefined, { signal });
  }
  if (waited && await engine.version()) return;
  const dir = await engine.folder(home);
  try {
    const file = join(dir, WEBVIEW_SETUP.file);
    try { await download(WEBVIEW_SETUP.url, file, null, { fetchImpl, retries: 3, signal: AbortSignal.any([signal, AbortSignal.timeout(ENGINE_DOWNLOAD_MS)]) }); }
    catch (error) { throw notDownloaded(error, { network: "engine_download", http: "engine_download" }); }
    signal.throwIfAborted();
    try { await engine.verify(file); await engine.install(file); }
    catch (error) { throw Object.assign(new Unfit("engine", error.message), { tried: { at: new Date(now()).toISOString(), detail: String(error.message).slice(0, 600) } }); }
  } finally { await tidy(dir); }
}

/** Остатки установок движка — прочь, даже когда он давно стоит. Не вышло — доставке окна не мешает. */
async function sweepEngine(home, platform, engine) {
  if (!engine?.byLiver(platform)) return;
  try { await engine.sweep(home); } catch { /* реестр или папка закрыты — в другой раз */ }
}

async function anyRunning(programs, platform) {
  for (const program of programs) if (await programRunning(program, platform)) return true;
  return false;
}

/** Папки и файлы прежних номеров — прочь. Запущенную программу не трогает; чужое не трогает тоже. */
async function sweep(home, keep, platform) {
  for (const entry of readdirSync(home, { withFileTypes: true })) {
    const { name } = entry;
    const version = name.replace(/\.json$/, "");
    const old = name.startsWith(".old-") || (!keep.includes(name) && ((VERSION.test(version) && version !== keep[0]) || ARCHIVE.test(name)));
    if (!old) continue;
    const path = join(home, name);
    try {
      if (entry.isDirectory() && await anyRunning(shellProgramsIn(path, platform), platform)) continue;
      const aside = name.startsWith(".old-") ? path : join(home, `.old-${name}`);
      if (aside !== path) renameSync(path, aside);
      rmSync(aside, { recursive: true, force: true });
    } catch { /* занята — уберётся при следующем запуске */ }
  }
}

/**
 * Поставить и проверить программу окна. parts — таблица версии, на которую переходят (по умолчанию — этой
 * копии); fresh — заново, по просьбе человека; clean — убрать прежние номера; engine null — движок страниц не
 * трогать (обновление: программу проверит запуск панели); judge false — только поставить: она нужна не для окна,
 * и записанная причина, почему окну она не годится, остаётся; signal — отмена и срок. Не бросает: { state: "ready" |
 * "unchecked" (экрана или движка нет — проверит тот, у кого они будут) | "failed" (reason, detail) |
 * "unsupported" (для этой системы сборки нет) | "busy" (ставит другой процесс) | "cancelled" }.
 */
export async function ensureWindowShell({
  parts = null, home = SHELL_HOME, platform = process.platform, target = partTarget(platform), env = process.env, fetchImpl, freeBytes,
  check = checkShell, judge = true, engine = WEBVIEW, fresh = false, clean = false, signal = new AbortController().signal, now = Date.now,
} = {}) {
  let release = null;
  try {
    const table = parts ?? packageParts();
    const part = table.shell;
    const [file] = partFiles(part, target);
    if (!file) return { state: "unsupported" };
    release = tryFileLock(join(home, "lock"), { staleMs: LOCK_STALE_MS, alive: lockOwnerAlive, ownerOnly: true });
    if (!release) return { state: "busy" };
    const archive = join(home, basename(file[0]));
    if (clean) await sweep(home, [part.version, basename(archive), `${basename(archive)}.part`], platform);
    if (clean) await sweepEngine(home, platform, engine);
    return await provide({ part, file, archive, home, platform, env, fetchImpl, freeBytes, check, judge, engine, fresh, signal, now });
  } catch (error) {
    return signal.aborted ? { state: "cancelled" } : unfit(error);
  } finally { release?.(); }
}

async function provide({ part, file: [url, sha256], archive, home, platform, env, fetchImpl, freeBytes, check, judge, engine, fresh, signal, now }) {
  const dir = join(home, part.version);
  const known = recordOf(home, part.version, platform);
  const placed = existsSync(shellProgramIn(dir, platform)) && !(fresh && known?.state === "failed");
  // Окно не открылось — проверка это не снимет: она его не открывает. Снимает человек (fresh) или новый номер.
  if (placed && (known?.state === "ready" || known?.reason === "window")) return known;
  const work = join(home, ".new");
  let tried = fresh ? null : known?.tried;
  let result;
  await tidy(work);
  try {
    if (!placed) {
      try { await fetchPart(url, archive, sha256, { fetchImpl, freeBytes, signal: AbortSignal.any([signal, AbortSignal.timeout(DOWNLOAD_MS)]) }); }
      catch (error) { throw notDownloaded(error, { network: "download", http: "absent" }); }
      await unpack(archive, work, platform);
    }
    if (judge && engine) await ensureEngine({ home, platform, tried, fetchImpl, engine, signal, now });
    if (judge && engine) tried = null;
    const program = shellProgramIn(placed ? dir : work, platform);
    result = judge ? await judged({ program, part, platform, env, check, engine, signal }) : { state: "unchecked" };
    if (!placed) {
      await flushTree(work); // папка с номером не должна пережить пропажу питания без своих файлов
      if (existsSync(dir)) await renameSoon(dir, join(home, `.old-${part.version}-${Date.now()}`));
      await renameSoon(work, dir);
      flushDir(home);
      await tidy(archive);
    }
  } catch (error) {
    if (signal.aborted) throw error; // отменили — о программе ничего не узнали
    result = unfit(error);
    tried = error.tried ?? tried;
  } finally { await tidy(work); }
  if (!judge && known?.state === "failed" && !retryLater(known)) return result;
  return writeRecord(home, part.version, platform, now, { ...result, ...(tried ? { tried } : {}) });
}

/** Проверка, если есть чем: экран виден, а движок, которого программе не хватило, не оставлен запуску панели. */
async function judged({ program, part, platform, env, check, engine, signal }) {
  if (!screenKnown(platform, env)) return { state: "unchecked" };
  try { return await check(program, part, { signal }); } catch (error) {
    if (!engine && error.reason === "engine") return { state: "unchecked", detail: String(error.message).slice(0, 600) };
    throw error;
  }
}

/** Ответ ask (ensureWindowShell), когда программу перестал ставить другой процесс; waitMs прошли — "busy". */
export async function whileBusy(ask, waitMs) {
  for (const until = Date.now() + waitMs; ;) {
    const status = await ask();
    if (status.state !== "busy" || Date.now() > until) return status;
    await pause(BUSY_POLL_MS);
  }
}

/**
 * Что известно о программе окна этой копии, без запуска программ: как у ensureWindowShell и "absent" — ещё не ставили
 * (fetched — архив уже здесь, сеть не нужна).
 */
export function windowShellStatus({ parts = null, home = SHELL_HOME, platform = process.platform, target = partTarget(platform) } = {}) {
  const part = (parts ?? packageParts()).shell;
  const [file] = partFiles(part, target);
  if (!file) return { state: "unsupported" };
  const known = recordOf(home, part.version, platform);
  if (known?.state === "failed") return known;
  if (!existsSync(shellProgramIn(join(home, part.version), platform))) return { state: "absent", fetched: existsSync(join(home, basename(file[0]))) };
  return known ?? { state: "unchecked" };
}

/** Программа окна нынешнего номера или null; any — нет её, годится любая: она только передаст команду открытому окну. */
export function placedShell({ parts = null, home = SHELL_HOME, platform = process.platform, any = false, programs = shellProgramsIn } = {}) {
  const versions = [(parts ?? packageParts()).shell.version, ...(any && existsSync(home) ? readdirSync(home).filter((name) => VERSION.test(name)) : [])];
  return versions.flatMap((version) => programs(join(home, version), platform)).find((program) => existsSync(program)) ?? null;
}

/** Программа, которая меняет задачи Планировщика заданий: умеет это та, что названа по-нынешнему. */
export const placedTaskProgram = (options = {}) => placedShell({ ...options, programs: (dir, platform) => [shellProgramIn(dir, platform)] });

/** Запомнить, что окно программы нынешнего номера не открылось: до «Проверить снова» или нового номера её не берут. */
export function noteWindowFailure(detail, { parts = null, home = SHELL_HOME, platform = process.platform, now = Date.now } = {}) {
  const { version } = (parts ?? packageParts()).shell;
  writeRecord(home, version, platform, now, { state: "failed", reason: "window", detail: String(detail).slice(0, 600) });
}
