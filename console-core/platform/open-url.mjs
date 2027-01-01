// Открыть адрес в программе человека — одна функция на всю панель (docs/БЕЗОПАСНОСТЬ.md, «Своя
// оболочка окна»): адрес бывает и от агентов. Своей строки запуска ни у кого больше нет.

import { spawn } from "node:child_process";
import { win32 } from "node:path";

import "./exec-search.mjs"; // не искать программы в текущей папке
import { desktopAppEnv } from "./programs.mjs";

/** Что открывается снаружи: страницы, почта, Telegram. Путь к файлу или программе — не адрес. */
const OUTSIDE = new Set(["https:", "http:", "mailto:", "tg:"]);

/**
 * Чем открыть адрес: {program, args, options} для spawn. Не адрес — исключение.
 *
 * Windows — Проводником, а не `cmd /c start`: cmd исполнил бы & внутри адреса как новую команду, а
 * браузер, открытый Проводником, не получает прав администратора от окна. Адрес — в кавычках: без
 * них Проводник режет его на «,» и «=», и ссылка с параметрами не открывается. Кавычки ставим сами
 * (Node берёт в них только аргументы с пробелами), поэтому внутри адреса их быть не должно.
 */
export function openUrlCommand(address, platform = process.platform, env = process.env) {
  const { protocol, href } = new URL(address);
  if (!OUTSIDE.has(protocol)) throw new Error(`not a web address: ${protocol}`);
  const url = href.replaceAll('"', "%22");
  if (platform === "win32") {
    return { program: win32.join(env.SystemRoot || env.windir || "C:\\Windows", "explorer.exe"), args: [`"${url}"`], options: { windowsVerbatimArguments: true } };
  }
  return { program: platform === "darwin" ? "/usr/bin/open" : "xdg-open", args: [url], options: {} };
}

/** Открыть адрес. false — открыть нечем (сервер без рабочего стола). */
export function openUrl(address, { platform = process.platform, env = process.env, spawnImpl = spawn } = {}) {
  const { program, args, options } = openUrlCommand(address, platform, env);
  return new Promise((done) => {
    const child = spawnImpl(program, args, { ...options, detached: true, stdio: "ignore", windowsHide: true, env: desktopAppEnv(env) });
    child.once("error", () => done(false));
    child.once("spawn", () => { child.unref(); done(true); });
  });
}
