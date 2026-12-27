// Служебный каталог моста (state) агенту Codex на запись закрыт: мост работает ВНЕ
// песочницы и с правами владельца пишет туда состояние, расписание и загрузки. Подменённый
// ссылкой файл он переписал бы где угодно (находка независимой проверки, 30.11.2026).
// Агенту на запись — только state/outbox.
//
// До этой правки весь state был доступен на запись, поэтому при старте проверяется:
// 1. не осталось ли подложенных ссылок (assertNoPlantedLinks);
// 2. действует ли запрет записи — исполнением команды под песочницей (verifyWriteLimits):
//    на Windows прежнее разрешение могло остаться в правах папки.

import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, readdirSync, rmdirSync } from "node:fs";
import { join } from "node:path";

import { PERMISSION_PROFILE_ID, issue, issueText } from "./sandbox-profile.mjs";
import { windowsCmd } from "./child-env.mjs";

// Папки, куда мост пишет сам. В outbox пишет агент, и мост туда не пишет ничего.
const HOST_DIRS = ["inbox", "usage", "images", "chat-log"];

/**
 * Ссылка в служебном каталоге — отказ от запуска. Второе имя файла (жёсткая ссылка) — тоже,
 * если хотя бы одно имя лежит вне проверенных папок, например в outbox. Все имена внутри —
 * это замок квитанций, оставшийся после падения моста (telegram-receipt-store.mjs): он
 * создаётся жёсткой ссылкой, и наружу такой файл не ведёт.
 */
export function assertNoPlantedLinks(stateDir) {
  if (!existsSync(stateDir) && !isLink(stateDir)) return;
  const planted = [];
  const named = new Map(); // файл с несколькими именами → найденные имена
  const check = (path) => {
    // bigint: номер файла на Windows не помещается в обычное число.
    const info = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (!info) return false; // временный файл другого процесса успел исчезнуть
    if (info.isSymbolicLink()) planted.push(path);
    else if (info.isFile() && info.nlink > 1n) {
      const key = `${info.dev}:${info.ino}`;
      const entry = named.get(key) ?? { nlink: info.nlink, paths: [] };
      entry.paths.push(path);
      named.set(key, entry);
    }
    return info.isDirectory();
  };
  if (check(stateDir)) {
    for (const name of readdirSync(stateDir)) {
      const path = join(stateDir, name);
      if (check(path) && HOST_DIRS.includes(name)) for (const inner of readdirSync(path)) check(join(path, inner));
    }
  }
  for (const { nlink, paths } of named.values()) if (nlink !== BigInt(paths.length)) planted.push(...paths);
  if (planted.length) {
    throw new Error(`в служебной папке агента есть ссылки, агент не запущен: ${planted.slice(0, 5).join("; ")}. Не открывайте и не удаляйте их, сообщите владельцу панели`);
  }
}

function isLink(path) {
  try { return lstatSync(path).isSymbolicLink(); } catch { return false; }
}

/** Команда «создать папку» — полным путём там, где PATH может быть подменён. */
export function makeDirCommand(path, platform = process.platform) {
  return platform === "win32" ? [windowsCmd(), "/d", "/c", "mkdir", path] : ["/bin/mkdir", "--", path];
}

/**
 * Под песочницей запись в protectedDir не проходит, а в writableDir проходит. Второе —
 * контроль: иначе «не записалось» могло бы значить, что команды вообще не исполняются.
 * Решает наличие папки на диске, а не только код команды. writableDir = "" — песочница
 * только для чтения. Возвращает список проблем и не бросает.
 */
export async function verifyWriteLimits(options) {
  return (await checkWriteLimits(options)).map((item) => issueText(item));
}

/** То же, что verifyWriteLimits, но проблемы — ключами словаря ({ key, params }). */
export async function checkWriteLimits({ request, workspace, protectedDirs, writableDir, sandboxPolicy = null }) {
  const problems = [];
  const errorText = (error) => (error instanceof Error ? error.message : String(error));
  // Песочница проверки — та же, что у ходов: профиль изоляции или, без него, sandboxPolicy
  // хода (агент на локальной модели на Windows: профиль с запретом чтения там не исполняется).
  const sandbox = sandboxPolicy ? { sandboxPolicy } : { permissionProfile: PERMISSION_PROFILE_ID };
  const attempt = async (dir) => {
    const probe = join(dir, `.write-check-${randomBytes(8).toString("hex")}`);
    try {
      const result = await request("command/exec", { command: makeDirCommand(probe), cwd: workspace, ...sandbox, timeoutMs: 30_000 });
      return { written: existsSync(probe), exitCode: result?.exitCode };
    } finally {
      // Пустая папка со случайным именем; rmdir по ссылке не идёт.
      if (existsSync(probe)) rmdirSync(probe);
    }
  };
  for (const dir of protectedDirs) {
    try {
      const { written, exitCode } = await attempt(dir);
      if (written || exitCode === 0) problems.push(issue("protected_writable", { path: dir }));
    } catch (error) {
      problems.push(issue("write_check_failed", { path: dir, error: errorText(error) }));
    }
  }
  if (writableDir) {
    try {
      if (!(await attempt(writableDir)).written) problems.push(issue("outbox_not_writable", { path: writableDir }));
    } catch (error) {
      problems.push(issue("write_check_failed", { path: writableDir, error: errorText(error) }));
    }
  }
  return problems;
}
