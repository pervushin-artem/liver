// Сообщение человеку, когда окна Liver нет (docs/ПЕРЕНОС.md, «Интерфейс платформы»): Windows — окно
// сообщения, macOS и Linux — уведомление. Нечем показать — молча: сообщение ни на что не влияет.

import { spawn } from "node:child_process";

import { windowsPowerShellEnv } from "../winps.mjs";
import { windowsProgram } from "./exec-search.mjs";

/** → [программа, аргументы, окружение]. Текст — параметром или переменной, не внутри команды. */
export function noticeCommand(text, platform = process.platform, env = process.env) {
  if (platform === "win32") {
    return [windowsProgram("powershell.exe", { platform, env }), ["-NoProfile", "-NonInteractive", "-Command", "[void](New-Object -ComObject WScript.Shell).Popup($env:LIVER_TEXT, 0, 'Liver', 64)"], { ...windowsPowerShellEnv(env), LIVER_TEXT: text }];
  }
  if (platform === "darwin") return ["/usr/bin/osascript", ["-e", "on run argv", "-e", "display notification (item 1 of argv) with title \"Liver\"", "-e", "end run", text], env];
  return ["notify-send", ["Liver", text], env];
}

/** Показать, если работа не кончилась за afterMs; → убрать (или уже не показывать). */
export function noticeAfter(text, { afterMs = 4000, command = noticeCommand, start = spawn } = {}) {
  let shown = null;
  const timer = setTimeout(() => {
    const [program, args, env] = command(text);
    shown = start(program, args, { stdio: "ignore", windowsHide: true, env });
    shown.on("error", () => { /* нечем показать */ });
    shown.unref();
  }, afterMs);
  return () => { clearTimeout(timer); shown?.kill(); };
}
