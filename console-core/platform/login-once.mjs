// Разовый запуск при следующем входе в систему (docs/ПЕРЕНОС.md, «Интерфейс платформы»). Им
// обновление страхуется от пропажи питания в миг, когда программы нет на месте и открыть её значком
// нельзя (update-journal.mjs). Ставится перед переходом и снимается после него, прав не требует.
//   Windows — RunOnce человека. «!» в имени: Windows убирает запись после команды, а не до неё.
//     conhost --headless — без окна консоли: node сам — консольная программа и мелькнул бы окном, у
//     powershell -WindowStyle Hidden оно тоже мелькает, wscript (VBScript) Windows убирает, а задача
//     Планировщика «при входе» требует прав администратора. Отдельного Node нет — скрипт выполняет
//     Electron, а переменную ему в этой строке не передать: её ставит файл resume.mjs.cmd рядом.
//     Строка длиннее 260 знаков не запускается — отказ;
//   Linux — файл автозапуска рабочего стола (XDG autostart);
//   macOS — не нужен: Liver.app сам запускает восстановление (launcherPlan, install/install-desktop.mjs),
//     а новая запись автозапуска каждый раз показывала бы человеку уведомление системы.
//
// LIVER_UPDATE_LOGIN=off — не трогать автозапуск этой машины (песочница тестов).

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { writeFileAtomic } from "../fsutil.mjs";
import { windowsProgram } from "./exec-search.mjs";

const RUN_ONCE = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\RunOnce";
const RUN_ONCE_MAX = 260;

/** Две копии Liver на одной машине — две записи. */
const nameFor = (root) => `liver-update-${createHash("sha256").update(root).digest("hex").slice(0, 12)}`;
const off = (env) => String(env.LIVER_UPDATE_LOGIN ?? "").trim().toLowerCase() === "off";
const winQuote = (word) => (/\s/.test(word) ? `"${word}"` : word);
// В Exec=: кавычки и обратная черта — для строки команды, «%» — поле подстановки.
const entryQuote = (text) => `"${String(text).replace(/(["`$\\])/g, "\\$1").replaceAll("%", "%%")}"`;

/**
 * Что сделать на этой системе: { kind: "registry", name, line, files } — строка разового запуска и файлы,
 * которые ей нужны, { kind: "file", path, content } или null — не нужен. electron — node не Node, а Electron.
 */
export function loginOncePlan({ root, node, electron = false, script, shell, platform = process.platform, env = process.env, home = homedir() }) {
  const name = nameFor(root);
  if (platform === "win32") {
    const conhost = `${windowsProgram("conhost.exe", { platform, env })} --headless`;
    if (!electron) return { kind: "registry", name: `!${name}`, line: `${conhost} ${winQuote(node)} ${winQuote(script)}`, files: [] };
    const path = `${script}.cmd`;
    // chcp — пути не только из латиницы; %~dpn0 — сам скрипт: имя этого файла без .cmd.
    const content = `@echo off\r\nchcp 65001 >nul\r\nset ELECTRON_RUN_AS_NODE=1\r\n"${node.replaceAll("%", "%%")}" "%~dpn0"\r\n`;
    return { kind: "registry", name: `!${name}`, line: `${conhost} ${winQuote(path)}`, files: [{ path, content }] };
  }
  if (platform === "darwin") return null;
  const config = String(env.XDG_CONFIG_HOME ?? "").startsWith("/") ? env.XDG_CONFIG_HOME : join(home, ".config");
  return { kind: "file", path: join(config, "autostart", `${name}.desktop`), content: `[Desktop Entry]\nType=Application\nName=Liver\nExec=/bin/sh ${entryQuote(shell)}\nTerminal=false\nNoDisplay=true\n` };
}

const reg = (args) => execFileSync(windowsProgram("reg.exe"), args, { windowsHide: true, stdio: "ignore", timeout: 15_000 });

/** Поставить: script — для Node, shell — то же для sh. Не вышло — исключение. */
export function setLoginOnce(options) {
  const { env = process.env, run = reg } = options;
  const plan = off(env) ? null : loginOncePlan(options);
  if (plan?.kind === "file") writeFileAtomic(plan.path, plan.content);
  if (plan?.kind !== "registry") return;
  if (plan.line.length > RUN_ONCE_MAX) throw new Error(`RunOnce: ${plan.line.length} > ${RUN_ONCE_MAX}`);
  for (const { path, content } of plan.files) writeFileAtomic(path, content);
  run(["add", RUN_ONCE, "/v", plan.name, "/t", "REG_SZ", "/d", plan.line, "/f"]);
}

/** Снять; нет его — не ошибка. */
export function clearLoginOnce(options) {
  const { env = process.env, run = reg } = options;
  const plan = off(env) ? null : loginOncePlan(options);
  if (plan?.kind === "file") rmSync(plan.path, { force: true });
  if (plan?.kind !== "registry") return;
  try { run(["delete", RUN_ONCE, "/v", plan.name, "/f"]); } catch { /* уже нет: reg отвечает ошибкой */ }
}
