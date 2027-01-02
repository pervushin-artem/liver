// Проверка настоящего обновления (checks.yml, install), запускается из поставленной Liver: в ней
// появляется новая версия с другими библиотеками, её ставит applyUpdate с настоящим npm ci и Electron, и
// открывается окно. Потом ещё одна версия, но обновление и его сторож убиты посередине: Liver открывают,
// как после пропажи питания, — возвращается прежняя версия, и окно открывается. И версия, которая прошла
// самопроверку, но её сервер панели не запускается: она возвращается сама, панель снова работает.
// Только для чистых машин CI: закрывает и открывает Liver. На Linux — внутри xvfb-run.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, lstatSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";

import { closeDesktopApp, desktopAppPids } from "../console-core/desktop-app.mjs";
import { electronBinary, headlessOzone } from "../console-core/platform/desktop.mjs";
import { windowsProgram } from "../console-core/platform/exec-search.mjs";
import { hasPosixModes } from "../console-core/platform/files.mjs";
import { readFleetStatus } from "../console-core/agent-status.mjs";
import { rejectedVersion } from "../console-core/update-trial.mjs";
import { windowsPowerShellEnv } from "../console-core/winps.mjs";

if (!process.env.CI) throw new Error("только для CI");
const app = join(import.meta.dirname, "..");
const data = join(app, "..", "data", "panel");
const desktop = join(app, "desktop");
const record = join(app, ".liver-update", "update.json");
const shot = join(process.env.RUNNER_TEMP, "liver-update.png");

const git = (args, { input, env } = {}) => execFileSync("git", args, { windowsHide: true, cwd: app, input, encoding: "utf8", env: { ...process.env, ...env } }).trim();
const head = () => git(["rev-parse", "HEAD"]);

async function until(what, ready, timeoutMs = 180_000) {
  for (const deadline = Date.now() + timeoutMs; Date.now() < deadline; await sleep(500)) { const got = await ready(); if (got) return got; }
  const log = join(data, "update-recovery.log");
  throw new Error(`не дождались: ${what}\n${existsSync(log) ? readFileSync(log, "utf8") : ""}`);
}

/** Новая версия — правка поверх нынешней: другие package-lock у моста и программы, часть file:. → sha */
function release(number, { serverFails = false } = {}) {
  const env = { GIT_INDEX_FILE: join(process.env.RUNNER_TEMP, "update.index"), GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };
  const json = (path, change) => { const value = JSON.parse(git(["show", `HEAD:${path}`])); change(value); return `${JSON.stringify(value, null, 2)}\n`; };
  const part = { name: "liver-check-part", version: number };
  const files = {
    "codex-bridge/package-lock.json": json("codex-bridge/package-lock.json", (lock) => { lock.liverCheck = number; }),
    "desktop/package.json": json("desktop/package.json", (own) => { own.dependencies = { ...own.dependencies, "liver-check-part": "file:check-part" }; }),
    "desktop/package-lock.json": json("desktop/package-lock.json", ({ packages }) => {
      packages[""].dependencies = { ...packages[""].dependencies, "liver-check-part": "file:check-part" };
      packages["check-part"] = part;
      packages["node_modules/liver-check-part"] = { resolved: "check-part", link: true };
    }),
    "desktop/check-part/package.json": `${JSON.stringify(part)}\n`,
  };
  if (serverFails) {
    const own = git(["show", "HEAD:web-panel/server.mjs"]);
    const start = "if (isMain(import.meta.url)) {";
    assert.ok(own.includes(start));
    files["web-panel/server.mjs"] = `${own.replace(start, `${start}\n  process.exit(7);`)}\n`;
  }
  git(["read-tree", "HEAD"], { env });
  for (const [path, text] of Object.entries(files)) git(["update-index", "--add", "--cacheinfo", `100644,${git(["hash-object", "-w", "--stdin"], { input: text })},${path}`], { env });
  const sha = git(["commit-tree", git(["write-tree"], { env }), "-p", "HEAD", "-m", `check ${number}`], { env });
  git(["update-ref", "refs/remotes/origin/main", sha]);
  return sha;
}

const env = { ...process.env, AGENT_CONSOLE_HOME: data };
/** Код с функцией name из файла поставленной копии — отдельным процессом. */
function withOwn(path, name, code) {
  const url = JSON.stringify(pathToFileURL(join(app, ...path)).href);
  return spawn(process.execPath, ["--input-type=module", "-e", `const { ${name} } = await import(${url}); ${code}`], { windowsHide: true, stdio: "inherit", env });
}
/** applyUpdate поставленной копии, как у сервера панели. options — текст подмен. */
const update = (sha, options = "") => withOwn(["console-core", "update.mjs"], "applyUpdate", `console.log(JSON.stringify(await applyUpdate("${sha}", { ${options} })));`);
/** Просьба к серверу панели, как у кнопки «Обновить». */
const askUpdate = (sha) => withOwn(["web-panel", "panel-session.mjs"], "openPanelSession",
  `const request = await openPanelSession(); await request("POST", "/api/update", { target: "${sha}", window: false }, { timeoutMs: 600_000 });`);
const exit = (child) => new Promise((done) => { child.once("exit", done); });

/** Открыть Liver, как значком. Снимок окна — на диске и не пустой; окно закрыто. */
async function openWindow() {
  rmSync(shot, { force: true });
  // На Linux без оконного менеджера окно само себя не снимает: снимок — с экрана.
  const screen = headlessOzone();
  spawn(electronBinary(desktop), [desktop], { detached: true, stdio: "ignore", env: { ...process.env, ...(screen ? {} : { LIVER_CAPTURE: shot }) } }).unref();
  await until("снимок окна", () => {
    if (screen) { try { execFileSync("import", ["-window", "root", shot], { windowsHide: true, stdio: "ignore" }); } catch { return false; } }
    return existsSync(shot) && statSync(shot).size > 15_000;
  });
  if (screen) await closeDesktopApp({ appDir: desktop });
  await until("окно закрыто", () => !desktopAppPids({ appDir: desktop }).length);
}
const part = () => join(desktop, "node_modules", "liver-check-part");

// Обновление при открытом окне: окно закрывается, библиотеки меняются, новая версия открывается.
const before = head();
spawn(electronBinary(desktop), [desktop], { detached: true, stdio: "ignore", env: process.env }).unref();
await until("программа открыта", () => desktopAppPids({ appDir: desktop }).length);
await sleep(10_000);
const first = release("1.0.0");
assert.equal(await exit(update(first)), 0, "обновление не прошло");
assert.equal(head(), first);
assert.equal(git(["status", "--porcelain"]), "", "обновление оставило изменённые файлы");
assert.ok(!existsSync(join(app, ".liver-update")), "папка обновления не убрана");
assert.ok(!lstatSync(part()).isSymbolicLink(), "часть file: — ссылка в убранную папку");
assert.equal(JSON.parse(readFileSync(join(part(), "package.json"), "utf8")).version, "1.0.0");
assert.ok(!desktopAppPids({ appDir: desktop }).length, "прежнее окно осталось открыто");
await openWindow();
console.log(`ok: ${before.slice(0, 7)} → ${first.slice(0, 7)}`);

// Обрыв: всё новое уже на местах, запись ещё есть. Сторож и обновление убиты — как без питания.
const second = release("2.0.0");
const updating = update(second, "selfCheck: () => new Promise(() => setInterval(() => {}, 1000))");
const libs = () => readdirSync(join(app, ".liver-update")).filter((name) => name.startsWith("libs-"));
await until("подмена библиотек", () => existsSync(record) && libs().some((name) => existsSync(join(app, ".liver-update", name, "desktop", "old")) && !existsSync(join(app, ".liver-update", name, "desktop", "new"))), 600_000);
await sleep(5_000); // новая программа пробуется запуском
if (hasPosixModes()) execFileSync("pkill", ["-9", "-f", "resume.mjs --watch"], { windowsHide: true });
else execFileSync(windowsProgram("powershell.exe"), ["-NoProfile", "-Command", "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -like '*resume.mjs* --watch*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }"], { windowsHide: true, env: windowsPowerShellEnv() });
const gone = exit(updating);
updating.kill("SIGKILL");
await gone;
assert.ok(existsSync(record) && head() === second, "оборвалось не посередине");
assert.equal(JSON.parse(readFileSync(join(part(), "package.json"), "utf8")).version, "2.0.0");
await openWindow();
assert.equal(head(), first, "прежняя версия не вернулась");
assert.ok(!existsSync(record));
assert.equal(git(["status", "--porcelain"]), "");
assert.equal(JSON.parse(readFileSync(join(part(), "package.json"), "utf8")).version, "1.0.0", "библиотеки не вернулись");
assert.deepEqual(JSON.parse(readFileSync(join(data, "update-problem.json"), "utf8")).map(({ key }) => key), ["update.recovered"]);
console.log(`ok: оборванное обновление до ${second.slice(0, 7)} вернулось на ${first.slice(0, 7)}`);

// Версия, у которой сервер панели не запускается: ставит её сама панель, как по кнопке «Обновить».
const panelWorks = async () => readFleetStatus(env).running
  && await exit(spawn(process.execPath, [join(app, "web-panel", "cli.mjs"), "status"], { windowsHide: true, stdio: "ignore", env })) === 0;
await until("панель работает", panelWorks);
const third = release("3.0.0", { serverFails: true });
assert.equal(await exit(askUpdate(third)), 0, "панель не поставила версию");
assert.equal(head(), third);
await until("неработающая версия вернулась", () => head() === first, 900_000);
await until("панель снова работает", panelWorks, 300_000);
await until("папка обновления убрана", () => !existsSync(join(app, ".liver-update")));
assert.equal(git(["status", "--porcelain"]), "");
assert.equal(JSON.parse(readFileSync(join(part(), "package.json"), "utf8")).version, "1.0.0", "библиотеки не вернулись");
assert.deepEqual(JSON.parse(readFileSync(join(data, "update-problem.json"), "utf8")).map(({ key }) => key), ["update.reverted"]);
assert.ok(rejectedVersion(data, third), "неудачная версия не запомнена");
console.log(`ok: неработающая ${third.slice(0, 7)} вернулась на ${first.slice(0, 7)}`);
process.exit(0);
