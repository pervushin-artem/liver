// Профиль прав Codex для изоляции проектов.
//
// Лаунчер (agents/codex/launch.ps1) собирает из реестра карту файловой системы и
// передаёт её в CODEX_TELEGRAM_PERMISSIONS:
//   { "filesystem": [[":root","read"], ["C:\\proj","write"], ["C:\\чужое","none"]],
//     "network": true }
// Мост объявляет её именованным профилем app-server (`-c permissions.<id>…`,
// `default_permissions`) и выбирает его на thread/turn полем `permissions` вместо
// `sandbox`/`sandboxPolicy` — так этот механизм устроен в Codex 0.166 (схема
// app-server, `generate-json-schema --experimental`).
//
// Что проверено исполнением 31.10.2026 (Codex 0.166, Windows, elevated sandbox):
// - "none" — запрет ОС: `type`, Get-Content и dir под песочницей получают «Отказано
//   в доступе»; свои "write"-папки читаются и пишутся;
// - "write" выдаётся конкретной песочнице: другая песочница в ту же папку писать
//   не может, даже если её туда пустили раньше;
// - НО "none" Codex ставит запретом ACL на ОБЩУЮ группу CodexSandboxUsers и не
//   снимает после работы. Запрет одного агента отрезает от папки ВСЕ песочницы
//   машины — в том числе агента, чья это папка (проверено: его чтение посреди
//   работы стало «Отказано»), и Codex самого оператора. Поэтому "none" лаунчер
//   ставит только на то, чем ни одна песочница пользоваться не должна (токены
//   Claude, каталог консоли, секретарь), а не на папки чужих проектов;
// - "none" требует elevated-бэкенда песочницы ([windows] sandbox = "elevated"),
//   а ":root" — обязательная база для него.

import { statSync } from "node:fs";

import { windowsCmd } from "./child-env.mjs";
import { translator } from "../console-core/i18n.mjs";

/**
 * Проблема изоляции — ключ словаря (locales/<язык>/core-isolation.json) с подстановками:
 * панель показывает её на своём языке, журнал моста — по-русски (issueText).
 */
export const issue = (key, params = {}) => ({ key: `isolation.problem.${key}`, params });
export const issueText = (item, t = translator("ru")) => t(item.key, item.params);
const errorText = (error) => (error instanceof Error ? error.message : String(error));

/**
 * Папки в корне проекта и данных, из которых Claude, Codex или git берут команды и
 * настройки. Агенту Codex они только для чтения. Сам Codex закрывает .git, .codex и
 * .agents, лишь если папка уже есть: новую вместе с хуком создавала одна команда
 * (исполнением, 0.166). Тот же список — в panel/agent-config.ps1.
 */
export const PROJECT_READONLY_DIRS = [".git", ".claude", ".codex", ".agents"];

export const PERMISSION_PROFILE_ID = "agentconsole";
const MODES = ["read", "write", "none"];

/** null — профиля нет (агент работает прежним sandbox/sandboxPolicy). Бросает
 *  на испорченном значении: молча запуститься без изоляции хуже, чем не запуститься. */
export function parsePermissions(json) {
  const raw = String(json ?? "").trim();
  if (!raw) return null;
  let parsed;
  try { parsed = JSON.parse(raw); } catch (error) { throw new Error(`CODEX_TELEGRAM_PERMISSIONS не разбирается: ${error.message}`); }
  const entries = Array.isArray(parsed?.filesystem) ? parsed.filesystem : null;
  if (!entries || !entries.length) throw new Error("CODEX_TELEGRAM_PERMISSIONS: нет карты filesystem");
  const filesystem = [];
  for (const entry of entries) {
    const [path, mode] = Array.isArray(entry) ? entry : [];
    if (typeof path !== "string" || !path || !MODES.includes(mode)) {
      throw new Error(`CODEX_TELEGRAM_PERMISSIONS: неверная запись ${JSON.stringify(entry)}`);
    }
    filesystem.push([path, mode]);
  }
  if (!filesystem.some(([path, mode]) => path === ":root" && mode === "read")) {
    throw new Error("CODEX_TELEGRAM_PERMISSIONS: нужна база \":root\" = read (без неё песочница Codex не стартует)");
  }
  return { filesystem, network: parsed.network === true };
}

// Строка TOML basic string совпадает с JSON-строкой по экранированию (\\ \" \n
// \uXXXX), кириллица допустима как есть — проверено исполнением.
const tomlString = (value) => JSON.stringify(value);

/** Аргументы `codex app-server`, объявляющие профиль. */
export function appServerPermissionArgs(permissions) {
  if (!permissions) return [];
  const fs = permissions.filesystem.map(([path, mode]) => `${tomlString(path)}=${tomlString(mode)}`).join(", ");
  return [
    "-c", `permissions.${PERMISSION_PROFILE_ID}.filesystem={${fs}}`,
    "-c", `permissions.${PERMISSION_PROFILE_ID}.network={enabled=${permissions.network ? "true" : "false"}}`,
    "-c", `default_permissions=${tomlString(PERMISSION_PROFILE_ID)}`,
  ];
}

export function deniedPaths(permissions) {
  return permissions ? permissions.filesystem.filter(([, mode]) => mode === "none").map(([path]) => path) : [];
}

/** Команда «перечислить папку» — полным путём там, где PATH может быть подменён. */
export function listCommand(path, platform = process.platform) {
  return platform === "win32" ? [windowsCmd(), "/d", "/c", "dir", "/a", "/b", path] : ["/bin/ls", "-a", "--", path];
}

/**
 * Команда «прочитать файл», не выводя его: `dir` и `ls` перечисляют файл по записи в папке
 * и проходят, даже когда сам файл закрыт, — запрет файла проверяется чтением содержимого.
 * Windows: copy в nul (содержимое никуда не уходит, отказ доступа — код 1); Linux, macOS —
 * открыть файл на чтение перенаправлением.
 */
export function readCommand(path, platform = process.platform) {
  return platform === "win32" ? [windowsCmd(), "/d", "/c", "copy", "/b", path, "nul"] : ["/bin/sh", "-c", ': < "$1"', "sh", path];
}

const isFileOnDisk = (path) => { try { return statSync(path).isFile(); } catch { return false; } };

/**
 * Проверка исполнением при каждом старте: каждый запрещённый путь под профилем
 * обязан быть НЕчитаем, рабочая папка — читаема. Контроль нужен ровно потому,
 * что запрет живёт в ACL общей группы и в настройке песочницы машины: если его
 * снимут (другой бэкенд, чужая правка ACL), агент не должен молча работать без
 * изоляции. `dir /a` и `ls -a` перечисляют и пустую папку («.», «..»), поэтому отказ —
 * это именно отказ доступа, а не пустота.
 *
 * request — app-server JSON-RPC (method, params) → result. Возвращает
 * { ok, checked, problems } и не бросает: решение принимает вызывающий.
 */
export async function verifyIsolation(options) {
  const { ok, checked, issues } = await checkIsolation(options);
  return { ok, checked, problems: issues.map((item) => issueText(item)) };
}

/** То же, что verifyIsolation, но проблемы — ключами словаря: { ok, checked, issues }. */
export async function checkIsolation({ request, permissions, workspace, existingPaths, isFile = isFileOnDisk }) {
  const problems = [];
  const denied = deniedPaths(permissions).filter((path) => existingPaths.has(path));
  const run = (path) => request("command/exec", {
    command: isFile(path) ? readCommand(path) : listCommand(path),
    cwd: workspace,
    permissionProfile: PERMISSION_PROFILE_ID,
    timeoutMs: 30_000,
  });
  try {
    const own = await run(workspace);
    if (own?.exitCode !== 0) problems.push(issue("workspace_unreadable", { code: String(own?.exitCode) }));
  } catch (error) {
    problems.push(issue("workspace_check_failed", { error: errorText(error) }));
  }
  for (const path of denied) {
    try {
      const result = await run(path);
      if (result?.exitCode === 0) problems.push(issue("denied_readable", { path }));
    } catch (error) {
      problems.push(issue("deny_check_failed", { path, error: errorText(error) }));
    }
  }
  return { ok: problems.length === 0, checked: denied.length, issues: problems };
}
