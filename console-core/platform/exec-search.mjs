// Программы Windows не ищутся в текущей папке. Импортируется ради действия — каждым
// модулем, который запускает программы (за этим следит tests/test-exec-search.mjs).
//
// Имя без пути («ffmpeg», «powershell.exe») Windows ищет сначала в текущей папке, а у
// роутера это папка проекта: положенный туда агентом из песочницы ffmpeg.exe запустился
// бы вне её. Исполнением (Node 22.23.1, 01.12.2026): подложенные ffmpeg, powershell,
// taskkill и cmd запускались и по текущей папке процесса, и по параметру cwd. С этой
// переменной — ни одного. Она наследуется дочерними программами.
//
// Системные программы вдобавок запускаются по полному пути (windowsProgram).

import { win32 } from "node:path";

import "./bundled.mjs"; // программы, которые Liver приносит с собой

if (process.platform === "win32") process.env.NoDefaultCurrentDirectoryInExePath = "1";

/** Полный путь системной программы Windows. На других системах — имя как есть. */
export function windowsProgram(name, { platform = process.platform, env = process.env } = {}) {
  if (platform !== "win32") return name;
  const system = win32.join(env.SystemRoot || env.windir || "C:\\Windows", "System32");
  return name === "powershell.exe" ? win32.join(system, "WindowsPowerShell", "v1.0", name) : win32.join(system, name);
}
