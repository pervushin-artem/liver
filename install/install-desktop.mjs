// Ставит программу Liver (desktop/): Electron в desktop/node_modules и значок запуска.
//   Windows — ярлык «Liver» на рабочем столе;
//   Linux   — liver.desktop в меню приложений (~/.local/share/applications) и на рабочем столе;
//   macOS   — программа ~/Applications/Liver.app (её видит Launchpad) и значок на рабочем столе.
// Программа окна (shell/, console-core/window-shell.mjs) ставится здесь же: первое открытие — сразу новым окном.
// Автозапуска с системой нет.
// Liver.app сначала возвращает прежнюю версию, если прошлое обновление оборвалось
// (console-core/update-journal.mjs); на Windows и Linux это делают запуск при входе в систему и сама
// программа (desktop/start.mjs).
// Здесь же — найти и закрыть запущенную программу этой папки (closeDesktopApp): её файлы
// заняты, пока она работает, а обновление и переезд кода их заменяют или переносят.
//
//   node install/install-desktop.mjs          поставить или обновить
//   node install/install-desktop.mjs --plan   показать, что будет сделано

import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { desktopDir as userDesktop } from "../console-core/paths.mjs";
import { bundledNode } from "../console-core/platform/bundled.mjs";
import { electronBinary, electronNeedsAppArmor, launcherKind, macBundleInfo, runsExecutable } from "../console-core/platform/desktop.mjs";
import { desktopFolder, listElectronProcesses, listShellPids } from "../console-core/platform/desktop-processes.mjs";
import { windowsProgram } from "../console-core/platform/exec-search.mjs"; // и не искать программы в текущей папке
import { xdgUserDirs } from "../console-core/platform/paths.mjs";
import { npmCommand } from "../console-core/platform/programs.mjs";
import { windowsPowerShellEnv } from "../console-core/winps.mjs";
import { writeFileDurable } from "../console-core/disk-flush.mjs";
import { forgetWindowRun } from "../console-core/window-mark.mjs";
import { ensureWindowShell } from "../console-core/window-shell.mjs";
import { FALLBACK, availableLanguages, panelTranslator, translator } from "../console-core/i18n.mjs";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");

// Путь к Electron и рабочий стол Windows — в console-core/platform/desktop.mjs; здесь — для прежних импортов.
export { desktopFolder, electronBinary };

const shQuote = (s) => `'${String(s).replaceAll("'", "'\\''")}'`;

/** Что и куда положить для запуска программы. desktopDir — рабочий стол. */
export function launcherPlan({ repo = REPO, platform = process.platform, home = homedir(), desktopDir = xdgUserDirs(platform) ? userDesktop({ ...process.env, USERPROFILE: home, HOME: home }, platform) : join(home, "Desktop") } = {}) {
  const appDir = join(repo, "desktop");
  const electron = electronBinary(appDir, platform);
  const kind = launcherKind(platform);
  if (kind === "shortcut") {
    return { kind, path: join(desktopDir, "Liver.lnk"), target: electron, args: `"${appDir}"`, workDir: appDir, icon: join(appDir, "icon.ico") };
  }
  if (kind === "bundle") {
    // Настоящая программа, а не Liver.command: тот открывал ещё и окно терминала.
    const path = join(home, "Applications", "Liver.app");
    const contents = join(path, "Contents");
    const update = join(repo, ".liver-update");
    return {
      kind, path, link: join(desktopDir, "Liver.app"), old: join(desktopDir, "Liver.command"),
      script: join(contents, "MacOS", "Liver"), plist: join(contents, "Info.plist"), icon: join(contents, "Resources", "icon.icns"), iconSource: join(appDir, "icon.png"),
      content: `#!/bin/sh\n# Liver: agent panel (agent-console)\n[ ! -f ${shQuote(join(update, "update.json"))} ] || /bin/sh ${shQuote(join(update, "resume.sh"))}\nexec ${shQuote(electron)} ${shQuote(appDir)}\n`,
      info: macBundleInfo({ CFBundleExecutable: "Liver", CFBundleShortVersionString: "1.0" }),
    };
  }
  // В .desktop пробелы и кавычки в Exec экранируются двойными кавычками. Описание — на
  // всех языках словаря: меню приложений само выберет язык системы.
  const q = (s) => `"${String(s).replace(/(["`$\\])/g, "\\$1")}"`;
  const comments = availableLanguages().filter((l) => l.id !== FALLBACK).map((l) => `Comment[${l.id}]=${translator(l.id)("install.desktop.comment")}`);
  return {
    kind, path: join(home, ".local", "share", "applications", "liver.desktop"), desktopPath: join(desktopDir, "liver.desktop"),
    content: ["[Desktop Entry]", "Type=Application", "Name=Liver", `Comment=${translator(FALLBACK)("install.desktop.comment")}`, ...comments, `Exec=${q(electron)} ${q(appDir)}`, `Icon=${join(appDir, "icon.png")}`, "Terminal=false", "Categories=Utility;", ""].join("\n"),
  };
}

/** pid запущенной программы Liver этой папки — Electron и своей оболочки, без вспомогательных процессов macOS. */
export function desktopAppPids({ appDir = join(REPO, "desktop"), platform = process.platform, list = listElectronProcesses } = {}) {
  const exe = resolve(electronBinary(appDir, platform));
  const running = list(platform);
  const electron = running.filter((p) => p.pid > 0 && p.pid !== process.pid && runsExecutable(p.command, exe, platform)).map((p) => p.pid);
  return [...electron, ...listShellPids(dirname(resolve(appDir)), { platform, list: () => running })];
}

/**
 * Закрыть программу Liver этой папки. Агенты, служба и сервер панели — отдельные процессы
 * и работают дальше. {closed} — какие процессы были открыты, {left} — какие не закрылись
 * (пусто — программа закрыта).
 */
export async function closeDesktopApp({ appDir = join(REPO, "desktop"), platform = process.platform, list = listElectronProcesses, kill = (pid) => process.kill(pid), log = () => {}, waitMs = 10_000, forget = forgetWindowRun } = {}) {
  const closed = desktopAppPids({ appDir, platform, list });
  if (!closed.length) return { closed, left: [] };
  log(panelTranslator()("install.desktop.closing", { pids: closed.join(", ") }));
  for (const pid of closed) { try { kill(pid); } catch { /* уже вышел */ } }
  const deadline = Date.now() + waitMs;
  let left = closed;
  while ((left = desktopAppPids({ appDir, platform, list })).length && Date.now() < deadline) await new Promise((r) => setTimeout(r, 250));
  forget(closed.filter((pid) => !left.includes(pid)));
  return { closed, left };
}

/** macOS: у поставленной раньше Liver.app этой папки — нынешний сценарий запуска (зовёт обновление). */
export function refreshLauncher({ repo = REPO, platform = process.platform, home = homedir() } = {}) {
  if (launcherKind(platform) !== "bundle") return;
  const { script, content } = launcherPlan({ repo, platform, home });
  const now = existsSync(script) ? readFileSync(script, "utf8") : null;
  if (!now || now === content || !now.includes(`exec ${shQuote(electronBinary(join(repo, "desktop"), platform))} `)) return;
  writeFileDurable(script, content, { mode: 0o755 });
}

/** macOS: собрать Liver.app и положить значок на рабочий стол. */
function installBundle(plan) {
  for (const file of [plan.script, plan.icon]) mkdirSync(dirname(file), { recursive: true });
  writeFileSync(plan.plist, plan.info);
  writeFileSync(plan.script, plan.content);
  chmodSync(plan.script, 0o755);
  try { execFileSync("/usr/bin/sips", ["-s", "format", "icns", plan.iconSource, "--out", plan.icon], { windowsHide: true, stdio: "ignore" }); } catch { /* будет обычный значок */ }
  try {
    // Прежний значок этой же панели, открывавший терминал.
    if (existsSync(plan.old) && readFileSync(plan.old, "utf8").includes("# Liver: agent panel")) rmSync(plan.old);
    let link = null;
    try { link = lstatSync(plan.link); } catch { /* нет */ }
    if (link?.isSymbolicLink()) rmSync(plan.link);
    if (!link || link.isSymbolicLink()) symlinkSync(plan.path, plan.link);
  } catch { /* рабочий стол macOS закрыт для установщика: программа есть в Launchpad */ }
}

/**
 * Ubuntu 23.10+ запрещает программам без профиля AppArmor пространства имён, и песочница
 * Electron не стартует: окно Liver, плашка агента и PDF молчат. Пакет .deb ставит профиль
 * сам (install/package/linux/apparmor), установке из git нужны права администратора —
 * вернуть готовые команды. null — ограничения нет или профиль уже есть.
 */
export function linuxSandboxFix({ electron, read = (path) => readFileSync(path, "utf8"), exists = existsSync } = {}) {
  let restricted = "0";
  try { restricted = read("/proc/sys/kernel/apparmor_restrict_unprivileged_userns").trim(); } catch { return null; }
  if (restricted !== "1") return null;
  const profile = apparmorProfile(electron);
  try { if (read("/etc/apparmor.d/liver").includes(profile.split("\n")[3])) return null; } catch { /* профиля нет */ }
  if (!exists(electron)) return null;
  return ["sudo tee /etc/apparmor.d/liver >/dev/null <<'LIVER'", ...profile.trimEnd().split("\n"), "LIVER", "sudo apparmor_parser -r /etc/apparmor.d/liver"];
}

/** Профиль AppArmor для Electron по этому пути — тот же, что в пакете .deb. */
export function apparmorProfile(electron) {
  const path = /[\s"]/.test(electron) ? `"${electron.replaceAll('"', '\\"')}"` : electron;
  return `abi <abi/4.0>,\ninclude <tunables/global>\n\nprofile liver ${path} flags=(unconfined) {\n  userns,\n  include if exists <local/liver>\n}\n`;
}

export function install({ repo = REPO, platform = process.platform, log = console.log } = {}) {
  const t = panelTranslator();
  const appDir = join(repo, "desktop");
  // Из установочного файла Electron уже на месте.
  if (!bundledNode() || !existsSync(electronBinary(appDir, platform))) {
    const npm = npmCommand(platform);
    log(t("install.desktop.electron"));
    // --no-save: package-lock.json не переписывается — изменённый, он навсегда запретил бы обновления (update.dirty).
    execFileSync(npm.program, ["install", "--no-save", "--no-audit", "--no-fund"], { windowsHide: true, cwd: appDir, stdio: "inherit", shell: npm.shell });
  }
  // Бывает, что npm не скачивает сам Electron (скрипты установки отключены) — докачать.
  if (!existsSync(electronBinary(appDir, platform))) execFileSync(process.execPath, [join(appDir, "node_modules", "electron", "install.js")], { windowsHide: true, stdio: "inherit" });
  const desktopDir = desktopFolder(platform);
  const plan = launcherPlan({ repo, platform, ...(desktopDir ? { desktopDir } : {}) });
  if (plan.kind === "shortcut") {
    // Путь с кириллицей — через переменные окружения, а не в тексте команды.
    const script = "$s=(New-Object -ComObject WScript.Shell).CreateShortcut($env:L_PATH); $s.TargetPath=$env:L_TARGET; $s.Arguments=$env:L_ARGS; $s.WorkingDirectory=$env:L_DIR; $s.IconLocation=$env:L_ICON; $s.Description=$env:L_DESC; $s.Save()";
    execFileSync(windowsProgram("powershell.exe"), ["-NoProfile", "-Command", script], { windowsHide: true, env: { ...windowsPowerShellEnv(), L_PATH: plan.path, L_TARGET: plan.target, L_ARGS: plan.args, L_DIR: plan.workDir, L_ICON: plan.icon, L_DESC: t("desktop.tray.tooltip") }, stdio: "inherit" });
  } else if (plan.kind === "bundle") {
    installBundle(plan);
  } else {
    mkdirSync(dirname(plan.path), { recursive: true });
    writeFileSync(plan.path, plan.content);
    chmodSync(plan.path, 0o755);
    // Linux: тот же значок на рабочем столе. Нет такой папки (система без рабочего стола) — только меню.
    if (plan.desktopPath && existsSync(dirname(plan.desktopPath))) {
      writeFileSync(plan.desktopPath, plan.content);
      chmodSync(plan.desktopPath, 0o755);
      // GNOME запускает значок со стола только после «Разрешить запуск»: отмечаем сразу, где это умеют.
      try { execFileSync("gio", ["set", plan.desktopPath, "metadata::trusted", "true"], { windowsHide: true, stdio: "ignore" }); } catch { /* не GNOME */ }
      log(t("install.desktop.done", { path: plan.desktopPath }));
    }
  }
  log(t("install.desktop.done", { path: plan.path }));
  if (electronNeedsAppArmor(platform)) {
    const fix = linuxSandboxFix({ electron: electronBinary(appDir, platform) });
    if (fix) log(`${t("install.desktop.apparmor")}\n  ${fix.join("\n  ")}`);
  }
  return plan;
}

/** Сколько ждать программу окна и движок страниц: дольше их поставит запуск панели. */
const WINDOW_MS = 5 * 60_000;

/** Поставить и проверить программу окна. Не вышло — Liver всё равно работает, прежним окном: установку это не валит. */
export async function installWindow({ ensure = ensureWindowShell, log = console.log } = {}) {
  const t = panelTranslator();
  log(t("install.desktop.window"));
  const { state, reason, detail } = await ensure({ signal: AbortSignal.timeout(WINDOW_MS) });
  if (!["ready", "unchecked", "unsupported", "busy"].includes(state)) log(t("install.desktop.window_later", { reason: [reason ?? state, detail].filter(Boolean).join(": ") }));
  return state;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    if (process.argv.includes("--plan")) console.log(JSON.stringify(launcherPlan({ ...(desktopFolder() ? { desktopDir: desktopFolder() } : {}) }), null, 2));
    else { install(); await installWindow(); }
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
