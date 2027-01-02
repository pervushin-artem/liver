// Права окна Liver на Windows настоящими процессами: окно — с обычными, сервер и служба — администратора, и программы
// человека работают с окном. Запускает check-window-rights.ps1 в сеансе обычного администратора, с его правами
// администратора; обычные процессы запускаются отсюда через задачу Планировщика с обычными правами. Только для CI.
//
//   node tools/check-window-rights.mjs <рабочая папка>
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { readFleetStatus } from "../console-core/agent-status.mjs";
import { PLAIN_ARG, elevationFacts, elevationState, tasksPlan } from "../console-core/elevation.mjs";
import { writeNewWindow } from "../console-core/i18n.mjs";
import { consoleHome } from "../console-core/paths.mjs";
import { listShellPids } from "../console-core/platform/desktop-processes.mjs";
import { applyTasks, runTask, uacOn } from "../console-core/platform/elevation.mjs";
import { windowsProgram } from "../console-core/platform/exec-search.mjs";
import { integrityLevels } from "../console-core/platform/window-rights.mjs";
import { ensureWindowShell, placedTaskProgram } from "../console-core/window-shell.mjs";
import { windowsPowerShellEnv } from "../console-core/winps.mjs";
import { closeDesktopApp, desktopAppPids, electronBinary } from "../install/install-desktop.mjs";
import { panelRunning } from "../web-panel/open-panel.mjs";
import { readPanelSettings } from "../web-panel/settings.mjs";

// Учётную запись заводит check-window-rights.ps1; переменных GitHub у её программ нет.
if (process.env.USERNAME !== "person") throw new Error("только для CI");

const ROOT = fileURLToPath(new URL("..", import.meta.url)).replace(/[\\/]$/, "");
const DESKTOP = join(ROOT, "desktop");
const WORK = process.argv[2];
const MEDIUM = 0x2000;
const HIGH = 0x3000;
const node = (...args) => spawnSync(process.execPath, args, { windowsHide: true, encoding: "utf8", timeout: 300_000 });
const powershell = (script, env = {}) => execFileSync(windowsProgram("powershell.exe"), ["-NoProfile", "-NonInteractive", "-Command", `$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'; ${script}`],
  { windowsHide: true, encoding: "utf8", timeout: 120_000, env: { ...windowsPowerShellEnv(), ...env } }).trim();

/** Запустить с обычными правами человека — как с рабочего стола. Код Liver в этом не участвует: он здесь проверяется. */
const asPerson = (program, args) => powershell(`
  $action = New-ScheduledTaskAction -Execute $env:CHECK_PROGRAM -Argument $env:CHECK_ARGS
  $who = New-ScheduledTaskPrincipal -UserId "$env:COMPUTERNAME\\$env:USERNAME" -LogonType Interactive -RunLevel Limited
  $settings = New-ScheduledTaskSettingsSet -MultipleInstances Parallel
  Register-ScheduledTask -TaskName 'liver-check-plain' -Action $action -Principal $who -Settings $settings -Force | Out-Null
  Start-ScheduledTask -TaskName 'liver-check-plain'`, { CHECK_PROGRAM: program, CHECK_ARGS: args.map((arg) => `"${arg}"`).join(" ") });

/** Открыть Liver «от имени администратора». */
const asAdministrator = (...args) => spawn(electronBinary(DESKTOP), [DESKTOP, ...args], { cwd: DESKTOP, detached: true, stdio: "ignore", windowsHide: false }).unref();

const shot = (name) => powershell(`Add-Type -AssemblyName System.Windows.Forms, System.Drawing
  $b = [Windows.Forms.Screen]::PrimaryScreen.Bounds; $i = New-Object Drawing.Bitmap $b.Width, $b.Height
  [Drawing.Graphics]::FromImage($i).CopyFromScreen(0, 0, 0, 0, $i.Size); $i.Save($env:CHECK_SHOT)`, { CHECK_SHOT: join(WORK, `${name}.png`) });

const restartLog = () => { const file = join(consoleHome(), "restart.log"); return existsSync(file) ? readFileSync(file, "utf8") : ""; };

async function until(what, ready, seconds = 120) {
  for (const limit = Date.now() + seconds * 1000; ;) {
    const got = await ready();
    if (got) { console.log(`ok: ${what}`); return got; }
    if (Date.now() > limit) {
      shot("failed");
      throw new Error(`${what}: окна ${desktopAppPids()}, оболочка ${listShellPids(ROOT)}, служба ${JSON.stringify(readFleetStatus().supervisor)}\n${restartLog()}`);
    }
    await pause(1_000);
  }
}

const port = () => readPanelSettings(process.env, { create: true }).port;
const serverPid = () => Number(powershell(`(Get-NetTCPConnection -LocalPort ${port()} -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1).OwningProcess`)) || null;
const servicePid = () => { const { running, supervisor } = readFleetStatus(); return running ? supervisor.pid : null; };
const level = (pid) => integrityLevels([pid]).processes.get(pid);

/** Все процессы окна: его программа, движок страниц, помощники на Node. */
function windowTree(pid) {
  const all = powershell('Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId)" }').split(/\r?\n/).map((line) => line.split(" ").map(Number));
  const tree = [pid];
  for (const parent of tree) tree.push(...all.filter(([child, of]) => of === parent && !tree.includes(child)).map(([child]) => child));
  return tree;
}

/** Страница окна говорит с сервером: соединение к его порту держит один из процессов окна. */
const connected = (pid) => {
  const owners = powershell(`Get-NetTCPConnection -RemotePort ${port()} -State Established -ErrorAction SilentlyContinue | ForEach-Object { $_.OwningProcess }`).split(/\s+/).map(Number);
  return windowTree(pid).some((one) => owners.includes(one));
};

/** Одно окно: своей оболочки (shell) или Electron; → его главный процесс. */
const oneWindow = (shell) => {
  const shells = listShellPids(ROOT);
  const electron = desktopAppPids().filter((pid) => !shells.includes(pid));
  if (shell) return shells.length === 1 && !electron.length ? shells[0] : null;
  if (shells.length || !electron.length) return null;
  // Главный — тот, чей родитель не Electron.
  const main = electron.filter((pid) => windowTree(pid).length > 1 && !electron.some((other) => other !== pid && windowTree(other).includes(pid)));
  return main.length === 1 ? main[0] : null;
};

/** Программа человека рядом с окном: видит ли она нажатие клавиши, пока окно активно, и может ли его сдвинуть. */
async function neighbour(pid) {
  const out = join(WORK, "neighbour.json");
  const script = join(ROOT, "tools", "window-neighbour.ps1");
  const files = [out, `${out}.ready`, `${out}.pressed`];
  for (const file of files) rmSync(file, { force: true });
  asPerson(windowsProgram("powershell.exe"), ["-NoProfile", "-WindowStyle", "Hidden", "-ExecutionPolicy", "Bypass", "-File", script, "-Window", pid, "-Out", out, "-Watch"]);
  await until("соседняя программа готова", () => existsSync(files[1]) || existsSync(out), 60);
  execFileSync(windowsProgram("powershell.exe"), ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script, "-Window", String(pid), "-Out", out], { windowsHide: true, encoding: "utf8", timeout: 60_000, env: windowsPowerShellEnv() });
  await until("ответ соседней программы", () => existsSync(out), 60);
  return JSON.parse(readFileSync(out, "utf8"));
}

/** Приёмка: окно с обычными правами и говорит с сервером, у которого права server; программы человека с ним работают. */
async function accept(what, { shell = true, server = HIGH } = {}) {
  const pid = await until(`${what}: одно окно`, () => oneWindow(shell));
  await until(`${what}: сервер отвечает`, () => panelRunning());
  await until(`${what}: служба работает`, servicePid);
  await until(`${what}: окно открыло страницу сервера`, () => connected(pid));
  const levels = integrityLevels(windowTree(pid)).processes;
  assert.equal(levels.get(pid), MEDIUM, `${what}: права окна`);
  assert.ok([...levels.values()].every((one) => one <= MEDIUM), `${what}: права процессов окна ${JSON.stringify([...levels])}`);
  assert.deepEqual([level(serverPid()), level(servicePid())], [server, server], `${what}: права сервера и службы`);
  const answer = await neighbour(pid);
  assert.deepEqual(answer, { seen: 3, moved: true, error: 0 }, `${what}: программа человека рядом с окном`);
  console.log(`ok: ${what}: окно ${pid} — обычные права, сервер и служба — ${server}, клавиши видны, окно двигается`);
  return pid;
}

/** Перезапуск Liver, как его делает сервер: прежний выходит, помощник поднимает новый. plain — помощник без прав. */
async function restart({ plain = false } = {}) {
  const old = serverPid();
  const args = [join(ROOT, "web-panel", "restart.mjs"), "--wait-pid", String(old)];
  const before = restartLog().length;
  const helper = plain ? null : spawn(process.execPath, args, { windowsHide: true, stdio: "ignore" });
  if (plain) asPerson(process.execPath, args);
  await pause(1_000);
  process.kill(old);
  await until("перезапуск закончен", () => /\] (done|failed)/.test(restartLog().slice(before)), 240);
  const log = restartLog().slice(before);
  console.log(log);
  assert.match(log, /\] done/);
  assert.match(log, /app opened/);
  helper?.unref();
  return log;
}

const elevation = (...args) => { const done = node(join(ROOT, "install", "elevation.mjs"), ...args); assert.equal(done.status, 0, `${args}: ${done.stdout}${done.stderr}`); };
const close = async () => assert.deepEqual((await closeDesktopApp({})).left, [], "окно не закрылось");

const facts = elevationFacts({ appDir: DESKTOP });
assert.ok(facts.token?.elevated && uacOn(), "проверке нужны права администратора и включённый UAC");
assert.equal(integrityLevels([process.pid]).shell, MEDIUM, "Проводник человека — с обычными правами");
const placed = await ensureWindowShell();
assert.equal(placed.state, "ready", JSON.stringify(placed));

elevation("on");
elevation("autostart", "on");
const set = elevationFacts({ appDir: DESKTOP });
assert.deepEqual([set.task?.highest, set.logon?.highest], [true, false], "права — у задачи сервера, у автозапуска их нет");

// Значок на рабочем столе: человек без прав, сервера ещё нет.
asPerson(electronBinary(DESKTOP), [DESKTOP]);
const first = await accept("значок");
shot("window");

// «Запуск от имени администратора» при открытом окне — то же окно.
asAdministrator();
await pause(20_000);
assert.equal(await accept("запуск с правами администратора, окно открыто"), first);

// «Перезапустить Liver» и переключение прав: окно то же.
await restart();
assert.equal(await accept("перезапуск"), first);
elevation("off");
await restart();
assert.equal(await accept("права выключены", { server: MEDIUM }), first);
elevation("on");
await restart({ plain: true });
assert.equal(await accept("права включены"), first);
assert.equal(elevationState(elevationFacts({ appDir: DESKTOP })), "on");

// «Запуск от имени администратора», когда Liver закрыт.
await close();
asAdministrator();
await accept("запуск с правами администратора");

// Окно, которое уже работает с правами администратора, — и то, чего в нём не могли программы человека. Перезапуск
// (им кончается и обновление) оставляет одно окно, обычное.
for (const shell of [true, false]) {
  const name = shell ? "своя оболочка" : "Electron";
  await close();
  writeNewWindow(process.env, shell);
  asAdministrator(PLAIN_ARG);
  const old = await until(`${name} с правами администратора`, () => oneWindow(shell));
  await until(`${name}: страница открыта`, () => connected(old));
  assert.equal(level(old), HIGH);
  const { seen, moved } = await neighbour(old);
  assert.deepEqual({ seen, moved }, { seen: 0, moved: false }, `${name}: проверка видит, что окно с правами программам человека не даётся`);
  const log = await restart();
  assert.match(log, /app with administrator rights closed/);
  assert.notEqual(await accept(`${name}: переход на обычные права`, { shell }), old);
}
writeNewWindow(process.env, true);

// Автозапуск: нынешняя задача и прежняя, с наивысшими правами.
const { names, token } = elevationFacts({ appDir: DESKTOP });
for (const highest of [false, true]) {
  await close();
  if (highest) {
    const plan = tasksPlan({ names, sid: token.sid, program: electronBinary(DESKTOP), highest, autostart: true });
    const done = await applyTasks({ ...plan, create: plan.create.map((task) => ({ ...task, highest })) }, { liver: placedTaskProgram(), elevate: false });
    assert.deepEqual(done, { ok: true });
  }
  assert.ok(runTask(names.logon));
  const pid = await until(`автозапуск${highest ? " прежней задачей" : ""}: значок у часов`, () => oneWindow(true));
  assert.equal(level(pid), MEDIUM);
}
await pause(15_000); // второго окна не появилось
assert.ok(oneWindow(true));

await close();
elevation("remove");
console.log("ok: права окна");
process.exit(0);
