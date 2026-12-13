// Ставит программу Liver (desktop/): Electron в desktop/node_modules и значок запуска.
//   Windows — ярлык «Liver» на рабочем столе;
//   Linux   — liver.desktop в меню приложений (~/.local/share/applications) и на рабочем столе;
//   macOS   — Liver.command на рабочем столе.
// Автозапуска с системой нет (решение владельца 03.12.2026).
// Здесь же — найти и закрыть запущенную программу этой папки (closeDesktopApp): её файлы
// заняты, пока она работает, а обновление и переезд кода их заменяют или переносят.
//
//   node install/install-desktop.mjs          поставить или обновить
//   node install/install-desktop.mjs --plan   показать, что будет сделано

import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { desktopDir as userDesktop } from "../console-core/paths.mjs";
import { FALLBACK, availableLanguages, panelTranslator, translator } from "../console-core/i18n.mjs";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");

/** Путь к исполняемому Electron внутри desktop/node_modules. */
export function electronBinary(appDir, platform = process.platform) {
  const dist = join(appDir, "node_modules", "electron", "dist");
  if (platform === "win32") return join(dist, "electron.exe");
  if (platform === "darwin") return join(dist, "Electron.app", "Contents", "MacOS", "Electron");
  return join(dist, "electron");
}

const shQuote = (s) => `'${String(s).replaceAll("'", "'\\''")}'`;

/** Что и куда положить для запуска программы. desktopDir — рабочий стол. */
export function launcherPlan({ repo = REPO, platform = process.platform, home = homedir(), desktopDir = platform === "linux" ? userDesktop({ ...process.env, USERPROFILE: home, HOME: home }, platform) : join(home, "Desktop") } = {}) {
  const appDir = join(repo, "desktop");
  const electron = electronBinary(appDir, platform);
  if (platform === "win32") {
    return { kind: "shortcut", path: join(desktopDir, "Liver.lnk"), target: electron, args: `"${appDir}"`, workDir: appDir, icon: join(appDir, "icon.ico") };
  }
  if (platform === "darwin") {
    return { kind: "script", path: join(desktopDir, "Liver.command"), content: `#!/bin/sh\n# Liver: agent panel (agent-console)\nexec ${shQuote(electron)} ${shQuote(appDir)} >/dev/null 2>&1 &\n` };
  }
  // В .desktop пробелы и кавычки в Exec экранируются двойными кавычками. Описание — на
  // всех языках словаря: меню приложений само выберет язык системы.
  const q = (s) => `"${String(s).replace(/(["`$\\])/g, "\\$1")}"`;
  const comments = availableLanguages().filter((l) => l.id !== FALLBACK).map((l) => `Comment[${l.id}]=${translator(l.id)("install.desktop.comment")}`);
  return {
    kind: "desktop-entry", path: join(home, ".local", "share", "applications", "liver.desktop"), desktopPath: join(desktopDir, "liver.desktop"),
    content: ["[Desktop Entry]", "Type=Application", "Name=Liver", `Comment=${translator(FALLBACK)("install.desktop.comment")}`, ...comments, `Exec=${q(electron)} ${q(appDir)}`, `Icon=${join(appDir, "icon.png")}`, "Terminal=false", "Categories=Utility;", ""].join("\n"),
  };
}

/** Процессы системы: [{pid, command}] — на Windows command — путь к исполняемому файлу, иначе — командная строка. */
function listProcesses(platform) {
  if (platform === "win32") {
    const out = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      "[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-CimInstance Win32_Process -Filter \"Name='electron.exe'\" | ForEach-Object { \"$($_.ProcessId)`t$($_.ExecutablePath)\" }"], { encoding: "utf8", windowsHide: true });
    return out.split(/\r?\n/).filter(Boolean).map((line) => { const [pid, command = ""] = line.split("\t"); return { pid: Number(pid), command }; });
  }
  const out = execFileSync("ps", ["-eo", "pid=,args="], { encoding: "utf8" });
  return out.split("\n").map((line) => /^\s*(\d+)\s+(.*)$/.exec(line)).filter(Boolean).map((m) => ({ pid: Number(m[1]), command: m[2] }));
}

/** pid запущенной программы Liver этой папки (её Electron), без вспомогательных процессов macOS. */
export function desktopAppPids({ appDir = join(REPO, "desktop"), platform = process.platform, list = listProcesses } = {}) {
  const exe = resolve(electronBinary(appDir, platform));
  const same = platform === "win32"
    ? (p) => p.command && resolve(p.command).toLowerCase() === exe.toLowerCase()
    : (p) => p.command === exe || p.command.startsWith(`${exe} `);
  return list(platform).filter((p) => p.pid > 0 && p.pid !== process.pid && same(p)).map((p) => p.pid);
}

/**
 * Закрыть программу Liver этой папки. Агенты, служба и сервер панели — отдельные процессы
 * и работают дальше. {closed} — какие процессы были открыты, {left} — какие не закрылись
 * (пусто — программа закрыта).
 */
export async function closeDesktopApp({ appDir = join(REPO, "desktop"), platform = process.platform, list = listProcesses, kill = (pid) => process.kill(pid), log = () => {}, waitMs = 10_000 } = {}) {
  const closed = desktopAppPids({ appDir, platform, list });
  if (!closed.length) return { closed, left: [] };
  log(panelTranslator()("install.desktop.closing", { pids: closed.join(", ") }));
  for (const pid of closed) { try { kill(pid); } catch { /* уже вышел */ } }
  const deadline = Date.now() + waitMs;
  let left = closed;
  while ((left = desktopAppPids({ appDir, platform, list })).length && Date.now() < deadline) await new Promise((r) => setTimeout(r, 250));
  return { closed, left };
}

function windowsDesktop() {
  return execFileSync("powershell.exe", ["-NoProfile", "-Command", "[Console]::OutputEncoding=[Text.Encoding]::UTF8; [Environment]::GetFolderPath('Desktop')"], { encoding: "utf8" }).trim();
}

export function install({ repo = REPO, platform = process.platform, log = console.log } = {}) {
  const t = panelTranslator();
  const appDir = join(repo, "desktop");
  const npm = platform === "win32" ? "npm.cmd" : "npm";
  log(t("install.desktop.electron"));
  execFileSync(npm, ["install", "--no-audit", "--no-fund"], { cwd: appDir, stdio: "inherit", shell: platform === "win32" });
  // Бывает, что npm не скачивает сам Electron (скрипты установки отключены) — докачать.
  if (!existsSync(electronBinary(appDir, platform))) execFileSync(process.execPath, [join(appDir, "node_modules", "electron", "install.js")], { stdio: "inherit" });
  const plan = launcherPlan({ repo, platform, ...(platform === "win32" ? { desktopDir: windowsDesktop() } : {}) });
  if (plan.kind === "shortcut") {
    // Путь с кириллицей — через переменные окружения, а не в тексте команды.
    const script = "$s=(New-Object -ComObject WScript.Shell).CreateShortcut($env:L_PATH); $s.TargetPath=$env:L_TARGET; $s.Arguments=$env:L_ARGS; $s.WorkingDirectory=$env:L_DIR; $s.IconLocation=$env:L_ICON; $s.Description=$env:L_DESC; $s.Save()";
    execFileSync("powershell.exe", ["-NoProfile", "-Command", script], { env: { ...process.env, L_PATH: plan.path, L_TARGET: plan.target, L_ARGS: plan.args, L_DIR: plan.workDir, L_ICON: plan.icon, L_DESC: t("desktop.tray.tooltip") }, stdio: "inherit" });
  } else {
    mkdirSync(dirname(plan.path), { recursive: true });
    writeFileSync(plan.path, plan.content);
    chmodSync(plan.path, 0o755);
    // Linux: тот же значок на рабочем столе. Нет такой папки (система без рабочего стола) — только меню.
    if (plan.desktopPath && existsSync(dirname(plan.desktopPath))) {
      writeFileSync(plan.desktopPath, plan.content);
      chmodSync(plan.desktopPath, 0o755);
      // GNOME запускает значок со стола только после «Разрешить запуск»: отмечаем сразу, где это умеют.
      try { execFileSync("gio", ["set", plan.desktopPath, "metadata::trusted", "true"], { stdio: "ignore" }); } catch { /* не GNOME */ }
      log(t("install.desktop.done", { path: plan.desktopPath }));
    }
  }
  log(t("install.desktop.done", { path: plan.path }));
  return plan;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    if (process.argv.includes("--plan")) console.log(JSON.stringify(launcherPlan(process.platform === "win32" ? { desktopDir: windowsDesktop() } : {}), null, 2));
    else install();
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
