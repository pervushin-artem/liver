// Библиотеки держателя консоли (node-pty, @xterm/headless) — в каталоге с версией:
// console-host/runtime/<хэш package-lock.json>/node_modules.
//
// Почему не console-host/node_modules. Агенты переживают обновление панели, а их держатели
// держат открытыми pty.node и conpty.dll: на Windows занятый файл не перезаписать, и `npm ci`
// поверх упал бы на половине (EBUSY), а откат — тем же образом. Каталог с версией новое
// обновление не трогает: оно ставит свой рядом, держатели работают со своим до выхода агента,
// а каталоги, которыми никто не пользуется, убирает следующая установка.
//
// `--ignore-scripts`: node-pty без готовой сборки для этой системы полез бы собирать себя
// (node-gyp, нужен компилятор). Готовые сборки есть для Windows и macOS; на Linux консоли
// держит tmux, и держатель там не нужен. После установки — проверка загрузкой в отдельном
// процессе: «поставилось» не значит «грузится».
//
// Этот файл грузят В ПРОЦЕССЕ ОБНОВЛЕНИЯ прежние версии панели (их update.mjs, defaultInstallHost):
// модули ядра, которые прежний код уже загрузил (paths, i18n, fsutil, version…), остаются в этом
// процессе прежними. Поэтому здесь — только имена, которые есть в ядре давно (consoleHome), и
// модули, которых прежнее обновление не грузит (platform/processes.mjs). Новое имя из уже
// загруженного модуля уронило бы обновление с 1.3002 на Windows (выпуск 1.3071: agent-status.mjs
// просил readJsonRequired у прежнего fsutil.mjs). Держит tests/test-console-host.mjs.

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { consoleHome } from "../console-core/paths.mjs";
import "../console-core/platform/exec-search.mjs"; // не искать программы в текущей папке
import { pidAlive } from "../console-core/platform/processes.mjs";

const run = promisify(execFile);
export const HOST_DIR = dirname(fileURLToPath(import.meta.url));
export const RUNTIME_ROOT = join(HOST_DIR, "runtime");
const READY = ".ready";

/** Есть ли держатель консолей на этой системе вообще. */
export const hostSupported = (platform = process.platform) => platform === "win32";

/** Имя каталога — первые 16 знаков sha256 от lock-файла: другой набор библиотек — другой каталог. */
export function runtimeName(hostDir = HOST_DIR) {
  // Концы строк приводятся к LF: git на Windows отдаёт файл с CRLF, а каталог не должен
  // зависеть от настройки git.
  const lock = readFileSync(join(hostDir, "package-lock.json"), "utf8").replace(/\r\n/g, "\n");
  return createHash("sha256").update(lock).digest("hex").slice(0, 16);
}

export function runtimeDir(hostDir = HOST_DIR) {
  return join(hostDir, "runtime", runtimeName(hostDir));
}

/** Готов ли каталог: отметка ставится только после проверки загрузкой. */
export const runtimeReady = (dir = runtimeDir()) => existsSync(join(dir, READY));

/** require из каталога библиотек (они CommonJS). */
export function loadRuntime(dir = runtimeDir()) {
  if (!runtimeReady(dir)) throw new Error(`библиотеки консолей не установлены: ${dir}`);
  const req = createRequire(join(dir, "package.json"));
  return { pty: req("node-pty"), headless: req("@xterm/headless"), serialize: req("@xterm/addon-serialize") };
}

const npm = (platform) => (platform === "win32" ? "npm.cmd" : "npm");

/**
 * Поставить библиотеки текущей версии, если их ещё нет. Ставит во временный каталог и
 * переименовывает: прерванная установка не оставит «готовый» полуфабрикат. Возвращает каталог.
 */
export async function installRuntime({ hostDir = HOST_DIR, platform = process.platform, exec = run, selfCheck = defaultSelfCheck } = {}) {
  const dir = runtimeDir(hostDir);
  if (runtimeReady(dir)) return { dir, installed: false };
  const temp = `${dir}.tmp-${process.pid}`;
  rmSync(temp, { recursive: true, force: true });
  mkdirSync(temp, { recursive: true });
  for (const file of ["package.json", "package-lock.json"]) copyFileSync(join(hostDir, file), join(temp, file));
  try {
    await exec(npm(platform), ["ci", "--ignore-scripts", "--no-audit", "--no-fund"], { cwd: temp, windowsHide: true, timeout: 600_000, shell: platform === "win32" });
    await selfCheck(temp);
    writeFileSync(join(temp, READY), new Date().toISOString());
    // Вторая установка (установщик и сервер панели разом) успела раньше — её каталог уже
    // могут держать запущенные держатели: не трогаем, свой убираем.
    if (runtimeReady(dir)) { rmSync(temp, { recursive: true, force: true }); return { dir, installed: false }; }
    rmSync(dir, { recursive: true, force: true });
    renameSync(temp, dir);
  } catch (error) {
    rmSync(temp, { recursive: true, force: true });
    throw error;
  }
  return { dir, installed: true };
}

/** Проверка загрузкой в отдельном процессе: битая сборка не уронит того, кто ставит. */
async function defaultSelfCheck(dir) {
  const code = "const p=require('node-pty');const h=require('@xterm/headless');require('@xterm/addon-serialize');if(typeof p.spawn!=='function'||typeof h.Terminal!=='function')process.exit(3)";
  await run(process.execPath, ["-e", code], { cwd: dir, windowsHide: true, timeout: 60_000 });
}

/**
 * Убрать каталоги прежних версий, которыми не пользуется ни один живой держатель.
 * inUse — множество имён каталогов (из файлов состояния держателей).
 */
export function pruneRuntimes({ hostDir = HOST_DIR, inUse = new Set(), isAlive = pidAlive } = {}) {
  const root = join(hostDir, "runtime");
  if (!existsSync(root)) return [];
  const keep = runtimeName(hostDir);
  const removed = [];
  for (const name of readdirSync(root)) {
    if (name === keep || inUse.has(name)) continue;
    const installing = /\.tmp-(\d+)$/.exec(name);   // идёт установка другим процессом
    if (installing && isAlive(Number(installing[1]))) continue;
    try { rmSync(join(root, name), { recursive: true, force: true }); removed.push(name); } catch { /* занят — в следующий раз */ }
  }
  return removed;
}

/** Каталоги библиотек, которыми пользуются живые держатели (поле runtime их файлов). */
export function runtimesInUse(env = process.env) {
  // Каталог runtime панели (agent-status.mjs, runtimeDir) — без agent-status.mjs: см. начало файла.
  const root = join(consoleHome(env), "runtime", "consoles");
  const names = new Set();
  if (!existsSync(root)) return names;
  for (const dir of readdirSync(root)) {
    try {
      const status = JSON.parse(readFileSync(join(root, dir, "holder.json"), "utf8"));
      if (typeof status.runtime === "string" && status.runtime) names.add(status.runtime);
    } catch { /* нет держателя */ }
  }
  return names;
}

/**
 * Библиотеки текущей версии на месте (поставить, если нет) и прежние убраны. Вызывают
 * установщик и сервер панели при запуске: так библиотеки появляются и после обновления,
 * и после ручного git pull. Не вышло — консоли откроются вкладками Windows Terminal.
 */
export async function ensureRuntime({ env = process.env, hostDir = HOST_DIR, platform = process.platform, install = installRuntime } = {}) {
  if (!hostSupported(platform)) return { supported: false };
  const result = await install({ hostDir, platform });
  return { supported: true, ...result, pruned: pruneRuntimes({ hostDir, inUse: runtimesInUse(env) }) };
}

// node console-host/runtime.mjs install
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv[2] !== "install") { process.stderr.write("usage: runtime.mjs install\n"); process.exit(2); }
  ensureRuntime().then((result) => {
    process.stdout.write(`${JSON.stringify(result)}\n`);
  }, (error) => { process.stderr.write(`${error.message}\n`); process.exit(1); });
}
