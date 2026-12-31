// Программа-обёртка tree-job-win.cs: где лежит, сборка и проба (docs/АРХИТЕКТУРА.md, «Снятие
// дерева процессов»). Только Windows; зовёт process-tree.mjs.
//
// Готовой программы в репозитории и установщике нет: её собирает на месте компилятор .NET
// Framework — тот же csc.exe, которым PowerShell исполняет Add-Type и без которого панель на Windows
// не работает. Сборка (~секунда) — один раз на версию исходников: имя файла — их хэш, место —
// <Liver>/data/runtime/process-job, рядом с другими программами, которые панель ставит сама.
// Обёртка работающей сессии открыта системой, и новая версия — другой файл, а не поверх него;
// прежние версии убирает следующая сборка, занятую — та, что после её выхода.
//
// Перед первым запуском в каждом процессе Node — проба: обёртка запускает cmd с известным кодом
// выхода. Компилятора нет, антивирус не пустил, задания запрещены — null: процессы запускаются без
// обёртки и снимаются по снимку, причина — одной строкой в stderr.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync } from "node:fs";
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
/** Не вышло — не пробовать снова это время: сборка и проба блокируют процесс. */
const RETRY_MS = 10 * 60_000;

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

/** Собрать обёртку в path: рядом под своим именем, затем переименовать — соседний процесс собирает то же. */
function build(path, { run = spawnSync, env = process.env } = {}) {
  const csc = findCsc({ env });
  if (!csc) throw new Error("no .NET Framework compiler");
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true });
  const draft = path.replace(/\.exe$/, `.${process.pid}.tmp.exe`);
  try {
    const out = run(csc, ["/nologo", "/target:exe", "/platform:anycpu", "/optimize+", "/codepage:65001", `/out:${draft}`, ...SOURCES],
      { cwd: dir, encoding: "utf8", windowsHide: true, timeout: BUILD_TIMEOUT_MS, stdio: ["ignore", "pipe", "pipe"] });
    if (out.error) throw out.error;
    if (out.status !== 0) throw new Error(`compiler exit ${out.status}: ${String(out.stdout).trim().slice(0, 500)}`);
    try { retryTransient(() => renameSync(draft, path), { attempts: 8, stepMs: 50 }); } catch (error) {
      if (!existsSync(path)) throw error; // сосед собрал раньше, и его файл уже работает
    }
  } finally { rmSync(draft, { force: true }); }
  const current = path.slice(dir.length + 1, -".exe".length);
  for (const name of readdirSync(dir)) {
    if (!name.startsWith(PREFIX) || name.startsWith(current)) continue;
    try { rmSync(join(dir, name)); } catch { /* прежняя версия ещё работает — уберёт следующая сборка */ }
  }
}

function probe(path, { run = spawnSync } = {}) {
  const out = run(path, ["run", windowsProgram("cmd.exe"), "/d", "/c", "exit", String(PROBE_CODE)],
    { encoding: "utf8", windowsHide: true, timeout: PROBE_TIMEOUT_MS, stdio: ["ignore", "ignore", "pipe"] });
  if (out.error) throw out.error;
  if (out.status !== PROBE_CODE) throw new Error(`probe exit ${out.status}: ${String(out.stderr).trim().slice(0, 300)}`);
}

/** get() — путь готовой обёртки или null; ответ помнится, пропавший файл собирается снова. */
export function createTreeJobTool({ env = process.env, run = spawnSync, exists = existsSync, now = Date.now, warn = (text) => console.error(text) } = {}) {
  let ready = null;
  let retryAt = 0;
  return {
    get() {
      if (ready && exists(ready)) return ready;
      ready = null;
      if (now() < retryAt) return null;
      try {
        const path = treeJobToolPath(env);
        if (!exists(path)) build(path, { run, env });
        probe(path, { run });
        ready = path;
      } catch (error) {
        retryAt = now() + RETRY_MS;
        warn(`[process job] wrapper unavailable, processes are stopped by a snapshot: ${error.message}`);
      }
      return ready;
    },
  };
}

/** Каталог обёртки → её createTreeJobTool: сборка и проба — раз на каталог в процессе. */
const tools = new Map();

/** Обёртка панели с окружением env. */
export function treeJobTool(env = process.env) {
  const dir = runtimeDir("process-job", env);
  if (!tools.has(dir)) tools.set(dir, createTreeJobTool({ env }));
  return tools.get(dir);
}
