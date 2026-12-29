// Пути по системам (docs/ПЕРЕНОС.md, «Интерфейс платформы»).

import { posix, win32 } from "node:path";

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

// Диски Windows и macOS обычно не различают регистр, диски Linux — различают.
const foldCase = (text, platform) => (platform === "linux" ? text : text.toLowerCase());
const pathsOf = (platform) => (platform === "win32" ? win32 : posix);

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

// --- Пути в правилах Claude Code ---------------------------------------------------------
//
// Путь в правиле — шаблон, а не строка. Проверено исполнением (Claude 2.1.332, Windows,
// 30.11.2026, по результату инструмента Read): правило deny на папку «br [x]» её НЕ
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
