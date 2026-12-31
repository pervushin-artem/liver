// Программа-обёртка tree-job-win.cs: где лежит, сборка и проба (docs/АРХИТЕКТУРА.md, «Снятие
// дерева процессов»). Только Windows; зовут process-tree.mjs и agent-stop.mjs.
//
// Готовой программы в репозитории и установщике нет: её собирает на месте компилятор .NET
// Framework — тот же csc.exe, которым PowerShell исполняет Add-Type и без которого панель на Windows
// не работает. Сборка (~секунда) — один раз на версию исходников: имя файла — их хэш, место —
// <Liver>/data/runtime/process-job, рядом с другими программами, которые панель ставит сама.
// Новая версия — другой файл, а не поверх прежнего: процессы, запущенные до обновления, работают со
// своим. Старые версии убирает сборка новой, но только заведомо ненужные (OLD_VERSION_MS).
//
// Готовит обёртку prepare(): сборка и проба (обёртка запускает cmd с известным кодом выхода) — раз на
// процесс Node, не блокируя его: синхронная сборка остановила бы пульс демона моделей и чаты. Пока
// она не готова, компилятора нет, антивирус не пустил или задания запрещены — процессы запускаются
// без обёртки и снимаются по снимку, а причина — строкой в журнале службы, не чаще раза в RETRY_MS.

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, utimesSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { retryTransient } from "../fsutil.mjs";
import { runtimeDir } from "../paths.mjs";
import { windowsProgram } from "./exec-search.mjs";

const SOURCES = ["tree-job-win.cs", "agent-job-win.cs", "process-snapshot-win.cs"].map((name) => fileURLToPath(new URL(`./${name}`, import.meta.url)));
const PREFIX = "liver-job-";
const BUILD_TIMEOUT_MS = 60_000;
const PROBE_TIMEOUT_MS = 15_000;
const PROBE_CODE = 7;
/** Не вышло — не пробовать снова это время; об одной и той же неполадке — одна строка за него. */
const RETRY_MS = 10 * 60_000;
/** Заведомо лишнее: версию не готовил ни один процесс столько (prepare обновляет время файла); черновик — дольше любой сборки. */
const OLD_VERSION_MS = 30 * 24 * 3600_000;
const OLD_DRAFT_MS = 3600_000;

/** Путь обёртки для этих исходников. */
export function treeJobToolPath(env = process.env) {
  const hash = createHash("sha256");
  for (const file of SOURCES) hash.update(readFileSync(file)).update("\0");
  return join(runtimeDir("process-job", env), `${PREFIX}${hash.digest("hex").slice(0, 16)}.exe`);
}

/** Компилятор .NET Framework этой Windows (на ARM — свой) или null. */
export function findCsc({ env = process.env, arch = process.arch, exists = existsSync } = {}) {
  const folders = [...(arch === "arm64" ? ["FrameworkArm64"] : []), "Framework64", "Framework"];
  return folders.map((folder) => join(env.SystemRoot || env.windir || "C:\\Windows", "Microsoft.NET", folder, "v4.0.30319", "csc.exe")).find((file) => exists(file)) ?? null;
}

/**
 * Запустить и дождаться: { status, error, stdout, stderr }; error — не запустилась или не уложилась в срок.
 * started(child) — сразу после запуска: разговор с программой, пока она работает.
 */
export function runFile(file, args, { started = () => {}, ...options } = {}) {
  return new Promise((done) => {
    const child = execFile(file, args, { ...options, encoding: "utf8", windowsHide: true }, (error, stdout, stderr) => {
      const exited = !error || typeof error.code === "number";
      done({ status: exited ? error?.code ?? 0 : null, error: exited ? null : error, stdout, stderr });
    });
    started(child);
  });
}

/** Убрать заведомо старое: версии и черновики других процессов, которые ещё могут быть нужны, остаются. */
function removeOld(dir, keep, now) {
  for (const name of readdirSync(dir)) {
    const file = join(dir, name);
    if (!name.startsWith(PREFIX) || file === keep) continue;
    try { if (now - statSync(file).mtimeMs > (name.endsWith(".tmp.exe") ? OLD_DRAFT_MS : OLD_VERSION_MS)) rmSync(file); }
    catch { /* работает или уже убрана соседом — уберёт следующая сборка */ }
  }
}

/** Собрать обёртку в path: рядом под своим именем, затем переименовать — соседний процесс собирает то же. */
async function build(path, { run, env, now }) {
  const csc = findCsc({ env });
  if (!csc) throw new Error("no .NET Framework compiler");
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true });
  const draft = path.replace(/\.exe$/, `.${process.pid}.tmp.exe`);
  try {
    const out = await run(csc, ["/nologo", "/target:exe", "/platform:anycpu", "/optimize+", "/codepage:65001", `/out:${draft}`, ...SOURCES], { cwd: dir, timeout: BUILD_TIMEOUT_MS });
    if (out.error) throw out.error;
    if (out.status !== 0) throw new Error(`compiler exit ${out.status}: ${String(out.stdout).trim().slice(0, 500)}`);
    try { retryTransient(() => renameSync(draft, path), { attempts: 8, stepMs: 50 }); } catch (error) {
      if (!existsSync(path)) throw error; // сосед собрал раньше, и его файл уже работает
    }
  } finally { rmSync(draft, { force: true }); }
  removeOld(dir, path, now());
}

async function probe(path, { run }) {
  const out = await run(path, ["run", windowsProgram("cmd.exe"), "/d", "/c", "exit", String(PROBE_CODE)], { timeout: PROBE_TIMEOUT_MS });
  if (out.error) throw out.error;
  if (out.status !== PROBE_CODE) throw new Error(`probe exit ${out.status}: ${String(out.stderr).trim().slice(0, 300)}`);
}

/**
 * Обёртка одной панели:
 *   prepare() — собрать и проверить, если ещё не готова: обещание пути или null, не отклоняется;
 *   path() — путь готовой сразу или null (тогда подготовка начата, если её срок пришёл);
 *   fail(text) — готовая не запускается: до следующей попытки работать без неё;
 *   report(kind, text) — строка в журнал, одна на вид неполадки за RETRY_MS;
 *   setLog(log) — журнал службы, log(строка); без него — stderr.
 */
export function createTreeJobTool({ env = process.env, run = runFile, exists = existsSync, now = Date.now, toolPath = treeJobToolPath, log = (text) => console.error(text) } = {}) {
  let ready = null;
  let pending = null;
  let retryAt = 0;
  const reported = new Map(); // вид неполадки → когда о ней сказано
  function report(kind, text) {
    if (reported.has(kind) && now() - reported.get(kind) < RETRY_MS) return;
    reported.set(kind, now());
    log(`[process job] ${text}`);
  }
  function fail(text) {
    ready = null;
    retryAt = now() + RETRY_MS;
    report("unavailable", `wrapper unavailable, processes are stopped by a snapshot: ${text}`);
  }
  async function make() {
    try {
      const path = toolPath(env);
      if (!exists(path)) await build(path, { run, env, now });
      await probe(path, { run });
      try { utimesSync(path, new Date(now()), new Date(now())); } catch { /* время — только для уборки старых версий */ }
      ready = path;
    } catch (error) { fail(error.message); }
    return ready;
  }
  function prepare() {
    if (ready && exists(ready)) return Promise.resolve(ready);
    ready = null;
    // Сброс — снаружи make: она может не дойти ни до одного ожидания, а присвоение здесь — позже неё.
    if (!pending && now() >= retryAt) pending = make().finally(() => { pending = null; });
    return pending ?? Promise.resolve(null);
  }
  function path() {
    void prepare();
    if (!ready && pending) report("not ready", "wrapper is not ready yet, this process will be stopped by a snapshot");
    return ready;
  }
  return { prepare, path, fail, report, setLog(next) { log = next; } };
}

/** Каталог обёртки → её createTreeJobTool: сборка и проба — раз на каталог в процессе. */
const tools = new Map();

/** Обёртка панели с окружением env. */
export function treeJobTool(env = process.env) {
  const dir = runtimeDir("process-job", env);
  if (!tools.has(dir)) tools.set(dir, createTreeJobTool({ env }));
  return tools.get(dir);
}
