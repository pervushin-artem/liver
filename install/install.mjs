// Установка Liver одной командой — одинаково на Windows, macOS и Linux:
//   node liver-setup/install/install.mjs [--to <папка>] [--autostart]
//
// Что получается (решение владельца 13.12.2026): в выбранном месте, по умолчанию в папке
// программ (Program Files, /Applications, /opt), — папка Liver, в ней app (программа: сам
// скачанный репозиторий) и data (всё, что накапливается), а на рабочем столе — ярлык.
// В папку программ пускают администратора, а панель обновляет себя и пишет данные без него.
// Поэтому права спрашиваются один раз: создать папку Liver, доступную только этому человеку. Метка data/liver-data.json говорит программе,
// что её данные — рядом (console-core/paths.mjs, ownDataRoot).
//
// Уже работающую установку не переносит: данные нашлись — программа ставится к ним или
// остаётся на месте. Для переезда — move-to-liver.mjs и move-app-to-liver.mjs.

import { execFileSync } from "node:child_process";
import { accessSync, chmodSync, constants, cpSync, existsSync, mkdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";

import { RUNTIME_DIR } from "../console-core/platform/bundled.mjs";
import { windowsProgram } from "../console-core/platform/exec-search.mjs"; // и не искать программы в текущей папке
import { hasPosixModes } from "../console-core/platform/files.mjs";
import { foldPathCase, pathsFor, programsDir } from "../console-core/platform/paths.mjs";
import { powershellScripts } from "../console-core/platform/programs.mjs";
import { windowsPowerShellEnv } from "../console-core/winps.mjs";
import { panelTranslator } from "../console-core/i18n.mjs";
import { LIVER_MARKER, PROJECTS_LAYOUT, hasLegacyData, liverDataRoot, liverDataTarget } from "../console-core/paths.mjs";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const real = (path) => { try { return realpathSync.native(path); } catch { return resolve(path); } };
const fold = (path, platform) => foldPathCase(real(path), platform);
const samePath = (a, b, platform) => fold(a, platform) === fold(b, platform);
const isInside = (path, dir, platform) => {
  const [p, d] = [fold(path, platform), fold(dir, platform)];
  return p === d || p.startsWith(d.endsWith("/") || d.endsWith("\\") ? d : `${d}${pathsFor(platform).sep}`);
};
const isLiver = (dir) => basename(dir).toLowerCase() === "liver";

// Обычная папка программ этой системы — console-core/platform/paths.mjs; здесь — для прежних импортов.
export { programsDir };

// Системные программы Windows — полным путём из System32, а не по имени через PATH: окно
// с правами администратора (createWithAdmin) иначе запустило бы первую найденную по PATH.
const POWERSHELL = () => windowsProgram("powershell.exe", { platform: "win32" });
const ICACLS = () => windowsProgram("icacls.exe", { platform: "win32" });
const psQuoted = (text) => `'${String(text).replaceAll("'", "''")}'`;

const inAnyCase = (path, dir) => `${resolve(path).toLowerCase()}\\`.startsWith(`${resolve(dir).toLowerCase()}\\`);
const currentSid = (run) => {
  const sid = String(run(POWERSHELL(), ["-NoProfile", "-Command", "[Security.Principal.WindowsIdentity]::GetCurrent().User.Value"], { windowsHide: true, encoding: "utf8", env: windowsPowerShellEnv() })).trim();
  if (!/^S-1-[\d-]+$/.test(sid)) throw new Error("no SID");
  return sid;
};
// SYSTEM и «Администраторы» — по SID: имена групп зависят от языка Windows.
const grants = (sid) => [sid, "S-1-5-18", "S-1-5-32-544"].map((id) => `*${id}:(OI)(CI)F`);

/**
 * Закрыть только что созданную папку от других пользователей компьютера: в ней будут токены
 * и переписка, а папку программ или корень диска читают все. В профиле Windows уже закрыто.
 */
export function closeFromOthers(dir, { platform = process.platform, run = execFileSync, home = homedir() } = {}) {
  if (hasPosixModes(platform)) { chmodSync(dir, 0o700); return; }
  if (inAnyCase(dir, home)) return;
  run(ICACLS(), [dir, "/inheritance:r", "/grant:r", ...grants(currentSid(run))], { windowsHide: true, stdio: "ignore" });
}

/**
 * Создать папку с правами администратора и отдать её одному этому человеку: в данных лежат
 * токены, а папку программ читают все пользователи компьютера. Только новую папку — права
 * существующей не меняются. Отказ человека — исключение.
 */
export function createWithAdmin(dir, { platform = process.platform, run = execFileSync, uid = process.getuid?.(), gid = process.getgid?.() } = {}) {
  if (hasPosixModes(platform)) {
    const owned = ["-o", String(uid), "-g", String(gid), "-m", "700"];
    run("sudo", ["install", "-d", ...owned, dir], { windowsHide: true, stdio: "inherit" });
    return;
  }
  const sid = currentSid(run);
  const quoted = psQuoted(dir);
  const inner = `$ErrorActionPreference='Stop'; New-Item -ItemType Directory -Path ${quoted} | Out-Null; & ${psQuoted(ICACLS())} ${quoted} /inheritance:r /grant:r ${grants(sid).map((g) => `'${g}'`).join(" ")} | Out-Null; exit $LASTEXITCODE`;
  const encoded = Buffer.from(inner, "utf16le").toString("base64");
  run(POWERSHELL(), ["-NoProfile", "-Command", `$ErrorActionPreference='Stop'; $p = Start-Process -FilePath ${psQuoted(POWERSHELL())} -Verb RunAs -WindowStyle Hidden -Wait -PassThru -ArgumentList '-NoProfile','-EncodedCommand','${encoded}'; exit $p.ExitCode`], { windowsHide: true, stdio: ["ignore", "ignore", "ignore"], env: windowsPowerShellEnv() });
}

/** Папка Liver для выбранного места; человек мог назвать и саму папку Liver. */
export function liverBase(answer, { cwd = process.cwd(), home = homedir() } = {}) {
  const text = String(answer).trim().replace(/^(["'])(.*)\1$/, "$2").replace(/^~(?=$|[\\/])/, () => home);
  const dir = resolve(cwd, text);
  return isLiver(dir) ? dir : join(dir, "Liver");
}

/**
 * Где уже всё решено: { base } — ставить к этим данным, { inPlace } — не переносить,
 * { installed } — другая копия уже стоит; null — новая установка, место выбирает человек.
 */
export function knownPlace({ repo = REPO, env = process.env, platform = process.platform } = {}) {
  const data = liverDataRoot(env, repo);
  if (data) {
    const app = join(dirname(data), "app");
    if (samePath(app, repo, platform)) return { inPlace: true };
    return existsSync(app) ? { installed: app } : { base: dirname(data) };
  }
  // Работает без метки: прежние каталоги или рабочий стол (установка без этого установщика).
  if (hasLegacyData(env) || existsSync(join(liverDataTarget(env), "panel"))) return { inPlace: true };
  // Репозиторий скачали сразу в Liver/app — место уже выбрано.
  return basename(repo).toLowerCase() === "app" && isLiver(dirname(repo)) ? { base: dirname(repo) } : null;
}

/** Разложить по местам: <base>/app и <base>/data с меткой. → { app, leftover } */
export function placeLiver({ base, repo = REPO, platform = process.platform, t = panelTranslator(), rename = renameSync, admin = createWithAdmin, log = console.log }) {
  const app = join(base, "app");
  const data = join(base, "data");
  if (!samePath(app, repo, platform)) {
    if (existsSync(app)) throw new Error(t("install.place.busy", { path: app }));
    if (isInside(base, repo, platform) && !samePath(base, repo, platform)) throw new Error(t("install.place.inside", { path: repo }));
  }
  let from = repo;
  let leftover = null;
  // Скачали в папку с именем liver там же, где будет Liver: сначала отодвинуть её.
  if (existsSync(base) && samePath(base, repo, platform)) {
    from = join(dirname(repo), `liver-setup-${process.pid}`);
    try { rename(repo, from); } catch { throw new Error(t("install.place.locked", { path: repo })); }
  }
  try {
    try {
      if (!existsSync(base)) {
        let mine = true;
        try { mkdirSync(base, { recursive: true }); } catch (error) {
          if (!["EPERM", "EACCES"].includes(error.code)) throw error;
          mine = false;
          log(t("install.place.admin", { path: base }));
          admin(base);
        }
        // Не закрылась — не оставлять: при повторе готовая папка осталась бы открытой.
        try { if (mine) closeFromOthers(base); } catch (error) { rmSync(base, { recursive: true, force: true }); throw error; }
      }
      mkdirSync(data, { recursive: true });
      accessSync(base, constants.W_OK);
      const probe = join(data, `.probe-${process.pid}`);
      writeFileSync(probe, "");
      rmSync(probe, { force: true });
    } catch { throw new Error(t("install.place.denied", { path: base })); }
    if (!samePath(app, from, platform)) {
      try { rename(from, app); } catch {
        // Другой диск или папка занята открытой в ней консолью: копия, прежняя остаётся.
        try { cpSync(from, app, { recursive: true, verbatimSymlinks: true }); } catch (error) { rmSync(app, { recursive: true, force: true }); throw error; }
        leftover = from;
      }
    }
  } catch (error) {
    if (from !== repo && !existsSync(app)) {
      // Вернуть скачанную папку на место: base при этом — только что созданная и пустая.
      rmSync(base, { recursive: true, force: true });
      rename(from, repo);
    }
    throw error;
  }
  const marker = join(data, LIVER_MARKER);
  if (!existsSync(marker)) writeFileSync(marker, `${JSON.stringify({ installedAt: new Date().toISOString(), layout: PROJECTS_LAYOUT })}\n`);
  return { app, leftover };
}

/**
 * Что запустить уже из папки программы. packaged — программа из установочного файла
 * (tools/build-package.mjs): библиотеки уже внутри, из сети ничего не берётся.
 */
export function installSteps({ app, platform = process.platform, autostart = false, packaged = false }) {
  const node = process.execPath;
  if (powershellScripts(platform)) {
    return [
      ...(packaged ? [] : [{ program: "npm.cmd", args: ["ci", "--no-audit", "--no-fund"], cwd: join(app, "codex-bridge"), shell: true, optional: "install.place.codex_failed" }]),
      { program: POWERSHELL(), args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", join(app, "install", "install.ps1"), ...(autostart ? ["-Autostart"] : [])], cwd: app, env: windowsPowerShellEnv() },
    ];
  }
  return [
    ...(packaged ? [] : [{ program: node, args: [join(app, "install", "setup.mjs")], cwd: app }]),
    { program: node, args: [join(app, "install", "install-desktop.mjs")], cwd: app },
    ...(autostart ? [{ program: node, args: [join(app, "install", "autostart.mjs"), "on"], cwd: app }] : []),
  ];
}

async function main() {
  const t = panelTranslator();
  const args = process.argv.slice(2);
  let to = null;
  let autostart = false;
  while (args.length) {
    const arg = args.shift();
    if (arg === "--autostart") autostart = true;
    else if (arg === "--to" && args[0]) to = args.shift();
    else { console.error(t("install.place.usage")); process.exit(2); }
  }
  if (process.getuid?.() === 0) throw new Error(t("install.setup.root"));
  // Запустили из PowerShell 7: его папки модулей ломают Windows PowerShell 5.1, которым идёт
  // установка. Без переменной 5.1 берёт свои.
  if (powershellScripts()) delete process.env.PSModulePath;
  const cwd = process.cwd();
  // Своя рабочая папка внутри скачанного не дала бы Windows её перенести.
  process.chdir(tmpdir());
  const known = knownPlace();
  if (known?.installed) throw new Error(t("install.place.installed", { path: known.installed }));
  let app = REPO;
  if (!known?.inPlace) {
    let place = null;
    if (known?.base) place = placeLiver({ base: known.base, t });
    else if (to !== null || !process.stdin.isTTY) place = placeLiver({ base: liverBase(to ?? programsDir(), { cwd }), t });
    else {
      const usual = programsDir();
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      try {
        while (!place) {
          const answer = await rl.question(`${t("install.place.ask", { path: join(usual, "Liver") })}\n> `);
          try { place = placeLiver({ base: liverBase(answer.trim() || usual, { cwd }), t }); } catch (error) { console.error(`${error.message}\n`); if (!existsSync(REPO)) throw error; }
        }
      } finally { rl.close(); }
    }
    app = place.app;
    console.log(t("install.place.placed", { app, data: join(dirname(app), "data") }));
    if (place.leftover) console.log(t("install.place.leftover", { path: place.leftover }));
  }
  if (!existsSync(join(app, ".git"))) console.log(t("install.place.no_git"));
  for (const step of installSteps({ app, autostart, packaged: existsSync(RUNTIME_DIR) })) {
    try { execFileSync(step.program, step.args, { windowsHide: true, cwd: step.cwd, stdio: "inherit", shell: step.shell === true, env: step.env ?? process.env }); } catch (error) {
      if (!step.optional) throw new Error(t("install.place.step_failed", { path: app }), { cause: error });
      console.log(t(step.optional));
    }
  }
  console.log(`\n${t("install.place.done")}`);
}

if (process.argv[1] && real(process.argv[1]) === real(fileURLToPath(import.meta.url))) {
  try { await main(); } catch (error) { console.error(error.message); process.exitCode = 1; }
}
