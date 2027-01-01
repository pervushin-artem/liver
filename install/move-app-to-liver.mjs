// Переезд кода панели в Liver\app (просьба владельца 02.12.2026: «одна папка на рабочем
// столе, внутри код приложения и данные»). Данные переносит move-to-liver.mjs, этот — сам
// репозиторий панели.
//
// Что держит путь к коду и что здесь чинится:
// - проекты реестра, чья рабочая папка или папка данных внутри репозитория (проект самой
//   панели) — пути переписываются;
// - разговоры Claude Code: он хранит их по рабочей папке, в .claude\projects\<папка как имя>.
//   Папки разговоров копируются под новое имя, иначе агенты проекта начали бы с чистого листа
//   (память агента — там же, в memory\);
// - git worktree: у каждой рабочей копии записан путь к основной — `git worktree repair`;
// - ярлык на рабочем столе — заново install\install.ps1 из новой папки.
// Лаунчеры, настройки сессий и команды таймеров берут путь из места скрипта при каждом
// запуске, им чинить нечего.
//
// Код нельзя перенести, пока из него что-то запущено: служба, веб-панель и агенты
// останавливаются (как при переезде данных) и поднимаются уже из новой папки. Программа
// Liver (её Electron — в desktop/node_modules переносимой папки) закрывается первой; не
// закрылась — переезд не начинается. Была открыта — открывается снова, уже из новой папки. Сбой до
// переноса ничего не меняет; папка не переехала (занята) — всё поднимается из прежней.
//
//   node install/move-app-to-liver.mjs plan
//   node install/move-app-to-liver.mjs run [--detach]

import { execFileSync, spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, openSync, renameSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { updateProject, updateRegistry } from "../console-core/config.mjs";
import { configPath, liverDataRoot, liverDataTarget } from "../console-core/paths.mjs";
import { isPathWithin } from "../console-core/platform/paths.mjs";
import { windowsProgram } from "../console-core/platform/exec-search.mjs"; // и не искать программы в текущей папке
import { powershellScripts } from "../console-core/platform/programs.mjs";
import { windowsPowerShellEnv } from "../console-core/winps.mjs";
import { closeDesktopApp } from "./install-desktop.mjs";

const REPO = resolve(fileURLToPath(new URL("..", import.meta.url)));

/** Имя папки разговоров Claude Code для рабочей папки (абсолютный путь): всё, кроме латиницы и цифр, — «-». */
export function claudeProjectKey(dir) {
  return String(dir).replace(/[^A-Za-z0-9]/g, "-");
}

/** Путь после переезда: то, что было внутри from, — внутри to. */
export function rebase(path, from, to) {
  if (!path || !isPathWithin(path, from)) return path;
  return join(to, resolve(path).slice(resolve(from).length));
}

/** Папка Liver: там, где её данные. */
const liverFolder = (env = process.env) => dirname(liverDataRoot(env) ?? liverDataTarget(env));

export function planApp({ env = process.env, repo = REPO } = {}) {
  const target = join(liverFolder(env), "app");
  const problems = [];
  if (existsSync(target)) problems.push(`${target} уже есть`);
  if (isPathWithin(repo, dirname(target))) problems.push(`код уже в ${dirname(target)}`);
  // Рабочая копия git worktree (.git — файл): переезжать должна основная, где работает панель.
  if (existsSync(join(repo, ".git")) && !statSync(join(repo, ".git")).isDirectory()) problems.push(`${repo} — рабочая копия git worktree, а не основная папка панели`);
  return { repo, target, problems };
}

/** Проекты реестра внутри репозитория — на новое место. Возвращает изменённые id. */
export function rebaseProjects(config, from, to) {
  let next = config;
  const changed = [];
  for (const project of config.projects) {
    const workDir = rebase(project.workDir, from, to);
    const dataDir = project.dataDir ? rebase(project.dataDir, from, to) : project.dataDir;
    if (workDir !== project.workDir || dataDir !== project.dataDir) {
      next = updateProject(next, project.id, { workDir, ...(dataDir ? { dataDir } : {}) });
      changed.push(project.id);
    }
  }
  return { config: next, changed };
}

/**
 * Папка разговоров Claude Code старого пути — копией под новое имя. Только папка самого
 * пути: имя вложенной папки (`<путь>-sub`) не отличить от соседней (`<путь>-old`). Копия
 * идёт во временную папку и переименовывается целиком: оборванная не выглядит готовой.
 */
export function copyClaudeTranscripts({ env = process.env, from, to, log = () => {} }) {
  const root = join(env.USERPROFILE || homedir(), ".claude", "projects");
  const source = join(root, claudeProjectKey(from));
  const dest = join(root, claudeProjectKey(to));
  if (!existsSync(source)) return [];
  if (existsSync(dest)) { log(`разговоры ${dest} уже есть — не трогаю`); return []; }
  const tmp = `${dest}.copy-${process.pid}`;
  rmSync(tmp, { recursive: true, force: true });
  try {
    cpSync(source, tmp, { recursive: true, preserveTimestamps: true, errorOnExist: true, force: false });
    renameSync(tmp, dest);
  } catch (error) {
    rmSync(tmp, { recursive: true, force: true });
    throw error;
  }
  return [dest];
}

/** Шаг после переноса: сбой пишется в журнал и не мешает остальным шагам и запуску. */
function step(log, failures, name, fn) {
  try { fn(); } catch (error) { failures.push(name); log(`${name}: не вышло — ${error.message}`); }
}

export async function runApp({ env = process.env, log = console.log, repo = REPO, closeApp = closeDesktopApp, openApp = null } = {}) {
  const { target, problems } = planApp({ env, repo });
  if (problems.length) throw new Error(problems.join("; "));
  // Программа Liver работает из переносимой папки: открытая, она не дала бы её перенести
  // (Windows) или осталась бы работать из старого места. Не закрылась — не начинаем.
  const app = await closeApp({ appDir: join(repo, "desktop"), log });
  if (app.left.length) throw new Error(`программа Liver не закрылась (pid ${app.left.join(", ")}): закройте её (значок в трее → «Закрыть программу») и запустите переезд снова`);
  const { restoreDecisions, startEverything, stopEverything } = await import("./move-to-liver.mjs");
  if (!openApp) {
    const { openDesktopApp } = await import("../web-panel/open-panel.mjs");
    openApp = (dir) => openDesktopApp({ dir });
  }
  const { consoleHome, secretaryRoot } = await import("../console-core/paths.mjs");
  const saved = { decisions: null, stoppedSecretaries: [] };
  // Секретарей остановка помечает operator-stop.json: метки остаются только у тех, кого
  // владелец остановил сам — и при сбое остановки тоже.
  const restore = () => restoreDecisions({ panel: consoleHome(env), secretary: secretaryRoot(env) }, saved.decisions, saved.stoppedSecretaries);
  try {
    await stopEverything(env, log, saved);
    restore();
    log(`переношу ${repo} → ${target}`);
    mkdirSync(dirname(target), { recursive: true });
    renameSync(repo, target);
  } catch (error) {
    log(`код не переехал (${error.code ?? error.message}): поднимаю панель из прежней папки`);
    try { restore(); } catch (e) { log(`решения службы не вернулись: ${e.message}`); }
    await startEverything(log).catch((e) => log(`панель не поднялась: ${e.message}`));
    throw error;
  }
  // Код уже в новой папке: что бы ни случилось дальше, панель поднимается оттуда.
  const failures = [];
  step(log, failures, "проекты реестра", () => {
    let moved = [];
    updateRegistry((found) => {
      if (!found) return null;
      const { config, changed } = rebaseProjects(found, repo, target);
      moved = changed;
      return config;
    }, configPath(env));
    if (moved.length) log(`проекты на новом месте: ${moved.join(", ")}`);
  });
  step(log, failures, "разговоры Claude Code", () => { for (const dest of copyClaudeTranscripts({ env, from: repo, to: target, log })) log(`разговоры: ${dest}`); });
  step(log, failures, "git worktree repair", () => execFileSync("git", ["worktree", "repair"], { windowsHide: true, cwd: target, stdio: "ignore" }));
  if (powershellScripts()) {
    step(log, failures, "ярлыки", () => {
      // Ярлык автозапуска install.ps1 пишет только с -Autostart: был — обновить и его.
      const startup = join(env.APPDATA || join(homedir(), "AppData", "Roaming"), "Microsoft", "Windows", "Start Menu", "Programs", "Startup", "Агенты (фон).lnk");
      execFileSync(windowsProgram("powershell.exe"), ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", join(target, "install", "install.ps1"), ...(existsSync(startup) ? ["-Autostart"] : [])], { windowsHide: true, stdio: "ignore", env: windowsPowerShellEnv() });
      log("ярлыки обновлены");
    });
  }
  await startEverything(log, join(target, "web-panel", "open.mjs")).catch((e) => { failures.push("запуск панели"); log(`панель не поднялась: ${e.message}`); });
  if (app.closed.length) {
    step(log, failures, "программа Liver", () => {
      openApp(join(target, "desktop"));
      log("программа Liver открыта из новой папки");
    });
  }
  log(failures.length ? `код в ${target}, но не вышло: ${failures.join(", ")}` : `готово: код в ${target}`);
  return { target, failures };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [command = "plan", ...flags] = process.argv.slice(2);
  try {
    if (command === "plan") {
      const { repo, target, problems } = planApp();
      console.log(`${repo} → ${target}`);
      for (const p of problems) console.log(`  нельзя: ${p}`);
      process.exit(problems.length ? 1 : 0);
    } else if (command === "run" && flags.includes("--detach")) {
      // Отдельный процесс — из папки вне репозитория: процесс с рабочей папкой внутри не дал
      // бы её перенести. Код загружается до переноса, дальше файлы не нужны.
      const base = liverFolder();
      mkdirSync(base, { recursive: true });
      const fd = openSync(join(base, "переезд.log"), "a");
      const child = spawn(process.execPath, [fileURLToPath(import.meta.url), "run"], { cwd: base, detached: true, stdio: ["ignore", fd, fd], windowsHide: true });
      child.unref();
      console.log(`Переезд кода идёт отдельным процессом (pid ${child.pid}), журнал: ${join(base, "переезд.log")}`);
    } else if (command === "run") {
      process.chdir(liverFolder());
      await runApp({ log: (line) => console.log(`[${new Date().toISOString()}] ${line}`) });
    } else {
      console.error("node install/move-app-to-liver.mjs plan | run [--detach]");
      process.exit(2);
    }
  } catch (error) {
    console.error(`[${new Date().toISOString()}] ошибка: ${error.message}`);
    process.exit(1);
  }
}
