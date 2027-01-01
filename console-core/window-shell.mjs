// Доставка своей оболочки окна (shell/, docs/АРХИТЕКТУРА.md, «Своя оболочка окна»): готовая программа из
// части shell таблицы tools/package-parts.json — в <программа>/runtime/shell/<номер>/. Её кладёт установщик
// (tools/build-package.mjs), обновление — до перехода на новую версию (update.mjs), а у копии, обновлённой
// кодом без этой части, — запуск панели (web-panel/server-window.mjs).
//
// Порядок: архив с sha256 из таблицы → временная папка → программа проверяет себя на этом компьютере
// (--check) → одно переименование. Негодная не встаёт; её архив остаётся, чтобы следующая попытка не
// качала его снова. Итог — <номер>.json рядом с папкой: он о программе этого номера на этом компьютере.
// Поставленная папка не меняется: новый номер встаёт рядом, а прежнюю убирает запуск панели, когда она
// никому не нужна.

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { flushDir, flushTree } from "./disk-flush.mjs";
import { tryFileLock } from "./file-lock.mjs";
import { isTransientFsError, readJsonOrDefault, writeFileAtomic } from "./fsutil.mjs";
import { RUNTIME_DIR } from "./platform/bundled.mjs";
import "./platform/exec-search.mjs"; // не искать программы в текущей папке
import { installWebview, webviewByInstaller, webviewVersion } from "./platform/webview2.mjs";
import { programRunning, screenKnown, shellProgramIn } from "./platform/window-shell.mjs";
import { fetchPart, packageParts, partFiles, partTarget, unpack } from "./runtime-parts.mjs";
import { lockOwnerAlive } from "./update-journal.mjs";

const SHELL_HOME = join(RUNTIME_DIR, "shell");
/** Сама программа отвечает не позже 40 с (shell/src/check.rs); дольше — зависла и она. */
const CHECK_TIMEOUT_MS = 60_000;
/** Программа вышла, а её помощники ещё держат вывод: ждать его конца незачем. */
const OUTPUT_GRACE_MS = 1_000;
const OUTPUT_LIMIT = 64 * 1024;
const LOCK_STALE_MS = 60_000;
const VERSION = /^\d+\.\d+\.\d+$/;
const ARCHIVE = /^liver-shell-.+\.tar\.gz(?:\.part)?$/;

/**
 * Почему окно не готово — коды; слова — settings.window.reason.* словаря. Нет сети (download,
 * engine_download) или файла в выпуске (absent) — пройдёт само.
 */
export const SHELL_REASONS = Object.freeze(["download", "absent", "engine_download", "wrong", "engine", "library", "silent", "start", "failed"]);
const PASSING = new Set(["download", "absent", "engine_download"]);
/** Пройдёт само: повторить позже без человека. */
export const retryLater = (result) => result.state === "busy" || PASSING.has(result.reason);

class Unfit extends Error {
  constructor(reason, detail) { super(String(detail ?? "").slice(0, 600)); this.reason = reason; }
}
/** Отказ словом кода; чужое исключение (диск, права) — failed. */
const unfit = (error) => ({ state: "failed", reason: error.reason ?? "failed", detail: String(error.message).slice(0, 600) });

const recordFile = (home, version) => join(home, `${version}.json`);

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
  if (/does not respond|did not open in time/.test(reason)) throw new Unfit("silent", reason);
  if (reason) throw new Unfit("failed", reason);
  const said = stderr.trim();
  throw new Unfit(/error while loading shared libraries/.test(said) ? "library" : "start", said || `exit code ${code}`);
}

/**
 * Годится ли программа на этом компьютере: { state: "ready", engine } или { state: "unchecked" } — экрана нет;
 * не годится — исключение с reason. Срок держится, что бы программа ни делала.
 */
export async function checkShell(program, part, { args = ["--check"], timeoutMs = CHECK_TIMEOUT_MS } = {}) {
  const outcome = await new Promise((done) => {
    const out = { stdout: "", stderr: "" };
    // Не из своей папки: открытую папку Windows не переименует.
    const child = spawn(program, args, { cwd: tmpdir(), windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let grace = null;
    const finish = (result) => {
      clearTimeout(limit);
      clearTimeout(grace);
      for (const name of ["stdout", "stderr"]) child[name]?.destroy();
      done({ ...out, ...result });
    };
    const limit = setTimeout(() => { child.kill("SIGKILL"); child.unref(); finish({ late: true }); }, timeoutMs);
    for (const name of ["stdout", "stderr"]) child[name]?.setEncoding("utf8").on("data", (text) => { out[name] = (out[name] + text).slice(-OUTPUT_LIMIT); });
    child.on("error", (error) => finish({ error }));
    child.on("exit", (code, signal) => { grace = setTimeout(() => finish({ code: code ?? signal }), OUTPUT_GRACE_MS); });
    child.on("close", (code, signal) => finish({ code: code ?? signal }));
  });
  if (outcome.late) throw new Unfit("silent", `no answer in ${timeoutMs / 1000} s`);
  if (outcome.error) throw new Unfit("start", outcome.error.message);
  return judge(outcome, part);
}

/** Переименовать, когда антивирус отпустит только что проверенную программу. */
async function renameSoon(from, to) {
  for (let attempt = 0; ; attempt++) {
    try { renameSync(from, to); return; } catch (error) {
      if (attempt >= 40 || !isTransientFsError(error)) throw error;
      await sleep(250);
    }
  }
}

/** Адреса файла движка: своя копия, потом та же у Microsoft — sha256 один. */
const engineFiles = (part, target) => partFiles(part, target).flatMap(([url, sha256]) => [url, part.source].filter(Boolean).map((from) => [from, sha256]));

/**
 * Движок страниц, который ставит Liver (Windows без WebView2). Не встал — второй раз этот же файл сам не
 * качается (tried — версия, которую уже пробовали): сотни мегабайт при каждом запуске не помогут.
 */
async function ensureEngine({ part, target, home, platform, tried, fetchImpl, engine }) {
  if (!engine.byLiver(platform)) return;
  const addresses = engineFiles(part, target);
  if (!addresses.length) return;
  const file = join(home, basename(new URL(addresses[0][0]).pathname));
  if (await engine.version()) {
    for (const rest of [file, `${file}.part`]) rmSync(rest, { force: true }); // движок поставили без нас
    return;
  }
  if (tried?.version === part.version) throw Object.assign(new Unfit("engine", tried.detail), { tried });
  const gaveUp = (error) => Object.assign(new Unfit("engine", error.message), { tried: { version: part.version, detail: String(error.message).slice(0, 600) } });
  let failure = null;
  for (const [url, sha256] of addresses) {
    try { await fetchPart(url, file, sha256, { fetchImpl }); failure = null; break; } catch (error) { failure = error; }
  }
  if (failure) throw failure.key || failure.absent ? new Unfit("engine_download", failure.message) : gaveUp(failure);
  try { await engine.install(file); } catch (error) { throw gaveUp(error); } finally { rmSync(file, { force: true }); }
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
      if (entry.isDirectory() && await programRunning(shellProgramIn(path, platform), platform)) continue;
      const aside = name.startsWith(".old-") ? path : join(home, `.old-${name}`);
      if (aside !== path) renameSync(path, aside);
      rmSync(aside, { recursive: true, force: true });
    } catch { /* занята — уберётся при следующем запуске */ }
  }
}

/**
 * Поставить и проверить программу окна. parts — таблица версии, на которую переходят (по умолчанию — этой
 * копии); fresh — заново, по просьбе человека; clean — убрать прежние номера. Не бросает: { state: "ready" |
 * "unchecked" (экрана нет — проверит тот, кому он виден) | "failed" (reason, detail) | "unsupported" (для этой
 * системы сборки нет) | "busy" (ставит другой процесс) }.
 */
export async function ensureWindowShell({
  parts = null, home = SHELL_HOME, platform = process.platform, target = partTarget(platform), env = process.env, fetchImpl = fetch,
  check = checkShell, engine = { byLiver: webviewByInstaller, version: webviewVersion, install: installWebview }, fresh = false, clean = false,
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
    return await provide({ part, file, archive, table, home, platform, target, env, fetchImpl, check, engine, fresh });
  } catch (error) {
    return unfit(error);
  } finally { release?.(); }
}

async function provide({ part, file: [url, sha256], archive, table, home, platform, target, env, fetchImpl, check, engine, fresh }) {
  const dir = join(home, part.version);
  const record = recordFile(home, part.version);
  const known = readJsonOrDefault(record);
  const placed = existsSync(shellProgramIn(dir, platform)) && !(fresh && known?.state === "failed");
  if (placed && known?.state === "ready") return known;
  const work = join(home, ".new");
  let tried = fresh ? null : known?.tried;
  let result;
  rmSync(work, { recursive: true, force: true });
  try {
    if (!placed) {
      try { await fetchPart(url, archive, sha256, { fetchImpl }); } catch (error) { throw new Unfit(error.key ? "download" : error.absent ? "absent" : "wrong", error.message); }
      await unpack(archive, work, platform);
    }
    await ensureEngine({ part: table.webview2, target, home, platform, tried, fetchImpl, engine });
    tried = null;
    result = screenKnown(platform, env) ? await check(shellProgramIn(placed ? dir : work, platform), part) : { state: "unchecked" };
    if (!placed) {
      await flushTree(work); // папка с номером не должна пережить пропажу питания без своих файлов
      if (existsSync(dir)) await renameSoon(dir, join(home, `.old-${part.version}-${Date.now()}`));
      await renameSoon(work, dir);
      flushDir(home);
      rmSync(archive, { force: true });
    }
  } catch (error) {
    result = { ...unfit(error), ...(error.tried ?? tried ? { tried: error.tried ?? tried } : {}) };
  } finally { rmSync(work, { recursive: true, force: true }); }
  result = { ...result, version: part.version, at: new Date().toISOString() };
  writeFileAtomic(record, `${JSON.stringify(result)}\n`);
  return result;
}

/** Что известно о программе окна этой копии, без запуска программ: как у ensureWindowShell и "absent" — ещё не ставили. */
export function windowShellStatus({ parts = null, home = SHELL_HOME, platform = process.platform, target = partTarget(platform) } = {}) {
  const part = (parts ?? packageParts()).shell;
  if (!partFiles(part, target).length) return { state: "unsupported" };
  const known = readJsonOrDefault(recordFile(home, part.version));
  if (known?.state === "failed") return known;
  if (!existsSync(shellProgramIn(join(home, part.version), platform))) return { state: "absent" };
  return known ?? { state: "unchecked" };
}
