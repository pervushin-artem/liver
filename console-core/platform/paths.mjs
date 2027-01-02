// Пути по системам (docs/ПЕРЕНОС.md, «Интерфейс платформы»).

import { isAbsolute, join, posix, relative, resolve, sep, win32 } from "node:path";

/**
 * Корень ЛОКАЛЬНОГО диска, на котором лежит путь; null — локального диска нет.
 *
 * На Windows это только «X:\». Сетевой путь (\\сервер\…) и пути устройств (\\?\…, \\.\…)
 * корнем не считаются: само обращение к \\сервер отдаёт ему учётные данные Windows, а
 * адрес может подсказать собеседник. Поэтому не path.parse().root: он их принимает.
 */
export function localDiskRoot(path, platform = process.platform) {
  const text = String(path ?? "");
  if (platform !== "win32") return posix.isAbsolute(text) ? "/" : null;
  return /^[A-Za-z]:[\\/]/.test(text) ? win32.parse(text).root : null;
}

/** Пути с буквой диска и обратным слэшем («C:\…») — Windows; иначе пути POSIX («/…»). */
export function hasDriveLetters(platform = process.platform) {
  return platform === "win32";
}

/** Вид путей этой системы — имя модуля node:path: "win32" или "posix". */
export function pathFlavor(platform = process.platform) {
  return hasDriveLetters(platform) ? "win32" : "posix";
}

/** Модуль путей этой системы (path.win32 или path.posix) — чтобы считать пути чужой системы в проверках. */
export function pathsFor(platform = process.platform) {
  return hasDriveLetters(platform) ? win32 : posix;
}

/** Разделитель каталогов в PATH: «;» на Windows, «:» на Linux и macOS. */
export function pathListSeparator(platform = process.platform) {
  return hasDriveLetters(platform) ? ";" : ":";
}

/** Значение PATH из окружения: на Windows имя переменной без учёта регистра (Path, PATH). */
export function pathEnvValue(env = process.env, platform = process.platform) {
  return hasDriveLetters(platform) ? Object.entries(env).find(([k]) => k.toUpperCase() === "PATH")?.[1] : env.PATH;
}

/** Папки из PATH по порядку: только полные пути, без кавычек, которыми их обрамляют на Windows. */
export function pathDirs(env = process.env, platform = process.platform) {
  return String(pathEnvValue(env, platform) ?? "").split(pathListSeparator(platform))
    .map((dir) => (hasDriveLetters(platform) ? dir.trim().replace(/^"(.*)"$/, "$1") : dir)).filter((dir) => pathsFor(platform).isAbsolute(dir));
}

/** Домашняя папка по окружению: USERPROFILE на Windows, HOME на Linux и macOS (может не быть). */
export function homeFromEnv(env = process.env, platform = process.platform) {
  return hasDriveLetters(platform) ? env.USERPROFILE : env.HOME;
}

/** Диски Windows и macOS обычно не различают регистр имён, диски Linux — различают. */
export function pathsIgnoreCase(platform = process.platform) {
  return platform !== "linux";
}

/** Путь для сравнения без учёта регистра там, где диск его не различает (Windows, macOS). */
export function foldPathCase(text, platform = process.platform) {
  return pathsIgnoreCase(platform) ? text.toLowerCase() : text;
}

/**
 * Путь для сравнения без учёта регистра только на Windows: буква диска и имена там приходят
 * в любом регистре. На macOS и Linux — как есть: сравниваются настоящие пути (realpath).
 */
export function foldDriveCase(text, platform = process.platform) {
  return hasDriveLetters(platform) ? text.toLowerCase() : text;
}

/** Ключ диска для счёта места: на Windows — буква диска, иначе — сама папка (общий корень не угадать). */
export function diskKey(path, platform = process.platform) {
  return hasDriveLetters(platform) ? win32.parse(path).root.toLowerCase() : path;
}

/** Обычная папка программ этой системы: Program Files, /Applications или /opt. */
export function programsDir({ platform = process.platform, env = process.env } = {}) {
  if (hasDriveLetters(platform)) return env.ProgramW6432 || env.ProgramFiles || "C:\\Program Files";
  return platform === "darwin" ? "/Applications" : "/opt";
}

/** Папки пользователя по XDG (~/.config/user-dirs.dirs, XDG_RUNTIME_DIR) — Linux. */
export function xdgUserDirs(platform = process.platform) {
  return platform === "linux";
}

/** Каналы между процессами — именованные каналы Windows (\\.\pipe\…); на Linux и macOS — Unix-сокеты. */
export function usesNamedPipes(platform = process.platform) {
  return platform === "win32";
}

/** Адрес канала по имени: \\.\pipe\<имя> на Windows, иначе <XDG_RUNTIME_DIR или /tmp>/<имя>.sock. */
export function ipcPath(name, platform = process.platform, env = process.env) {
  return usesNamedPipes(platform) ? `\\\\.\\pipe\\${name}` : join(env.XDG_RUNTIME_DIR || "/tmp", `${name}.sock`);
}

const foldCase = foldPathCase;
const pathsOf = pathsFor;

/** Ключ для сравнения путей: одна папка — один ключ (без обращения к диску). */
export function pathKey(path, platform = process.platform) {
  const full = pathsOf(platform).resolve(path);
  return foldCase(full.replace(platform === "win32" ? /\\+$/ : /\/+$/, ""), platform);
}

/** Путь внутри папки (или это она сама) — по тексту, без обращения к диску. */
export function isPathWithin(child, parent, platform = process.platform) {
  const { sep } = pathsOf(platform);
  return `${pathKey(child, platform)}${sep}`.startsWith(`${pathKey(parent, platform)}${sep}`);
}

/** Путь строго внутри папки root, не она сама: файлы из отметок и архивов наружу не выводят. */
export function isInside(root, path) {
  const rel = relative(resolve(root), resolve(path));
  return Boolean(rel) && !rel.startsWith("..") && !rel.split(sep).includes("..") && !isAbsolute(rel);
}

// --- Пути в правилах Claude Code ---------------------------------------------------------
//
// Путь в правиле — шаблон, а не строка. Проверено исполнением (Claude 2.1.332, Windows,
// по результату инструмента Read): правило deny на папку «br [x]» её НЕ
// закрывает — [x] значит «один знак из набора». «?» (любой один знак) вместо скобок
// закрывает. Круглые и фигурные скобки и «!» правило не ломают.
const WINDOWS_WILDCARDS = /[[\]*?]/g;
const POSIX_WILDCARDS = /[[\]*?\\]/g; // обратный слэш там — обычный знак имени, а в шаблоне — экранирование

function rulePathText(path, platform) {
  if (platform === "win32") {
    const full = win32.resolve(path).replace(/\\+$/, "");
    const m = /^([A-Za-z]):\\?(.*)$/.exec(full);
    return m ? `//${m[1].toLowerCase()}/${m[2].replaceAll("\\", "/")}`.replace(/\/+$/, "") : full.replaceAll("\\", "/");
  }
  // Абсолютный путь в правилах — с двух слэшей. «/home/…» Claude Code понял бы как путь от
  // файла настроек, и запрет молча не действовал бы.
  return `/${posix.resolve(path)}`.replace(/(?<=.)\/+$/, "");
}

/**
 * Путь для правил-ЗАПРЕТОВ (deny): знаки шаблона заменены на «?». Запрет может задеть
 * соседа, чьё имя отличается только этими знаками, но свою папку закроет всегда.
 * Тот же результат на Windows обязан давать ConvertTo-ClaudeRulePath (panel/agent-isolation.ps1).
 */
export function claudeDenyPath(path, platform = process.platform) {
  return rulePathText(path, platform).replace(platform === "win32" ? WINDOWS_WILDCARDS : POSIX_WILDCARDS, "?");
}

/**
 * Путь для правил-РАЗРЕШЕНИЙ (allow) или null, если в нём есть знаки шаблона: такое
 * разрешение открыло бы не ту папку. Нет правила — Claude Code спросит или откажет.
 */
export function claudeAllowPath(path, platform = process.platform) {
  const text = rulePathText(path, platform);
  return text === claudeDenyPath(path, platform) && !text.includes("?") ? text : null;
}
