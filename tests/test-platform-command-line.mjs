// Что запущено по командной строке процесса (console-core/platform/command-line.mjs) и кого по ней
// щадит остановка (console-core/reap-targets.mjs): службы панели и лаунчеры узнаются на трёх
// системах, а процессы агента, где те же пути — в роли, папке или файле команды, — нет. Только
// данные, без процессов.
import test from "node:test";
import assert from "node:assert/strict";

import { joinWords, launchedBy, quotePaths, words } from "../console-core/platform/command-line.mjs";
import { isAgentLauncher, isPanelProcess } from "../console-core/reap-targets.mjs";

const SERVICES = [
  // Windows
  'powershell.exe -NoProfile -ExecutionPolicy Bypass -File "C:\\my app\\panel\\launch-all.ps1" -Headless',
  '"C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File C:\\app\\panel\\launch-all.ps1',
  '"C:\\Program Files\\nodejs\\node.exe" "C:\\my app\\web-panel\\server.mjs"',
  "C:\\Program Files\\nodejs\\node.exe C:\\app\\web-panel\\server.mjs",
  "C:\\app\\runtime\\node\\node.exe C:\\app\\web-panel\\open.mjs --no-browser",
  'node "C:\\app\\web-panel\\restart.mjs"', '"node" "C:\\app\\web-panel\\restart-launch.mjs" "x"',
  '"C:\\n\\node.exe" "C:\\app\\console-core\\timers.mjs" daemon',
  "node C:\\app\\console-core\\model-server\\daemon.mjs", "node C:\\app\\console-core\\model-server\\guard.mjs x", "node --max-old-space-size=64 C:\\app\\console-core\\model-server\\engine.mjs",
  '"C:\\my app\\desktop\\node_modules\\electron\\dist\\electron.exe" "C:\\my app\\desktop"',
  '"C:\\app\\desktop\\node_modules\\electron\\dist\\electron.exe" C:\\app\\desktop\\ --via-task',
  '"C:\\app\\desktop\\node_modules\\electron\\dist\\electron.exe" C:\\app\\web-panel\\server.mjs',
  '"C:\\Programs\\Liver.exe"', "C:\\Programs\\Liver.exe --hidden",
  "node C:\\app\\install\\install.mjs --autostart", '"node.exe" "C:\\app\\install\\move-to-liver.mjs" run',
  // Linux и macOS
  "/usr/bin/node /home/u/app/console-core/service/service.mjs", "node console-core/service/service.mjs", "node ./web-panel/server.mjs",
  "/usr/bin/nodejs /home/u/app/web-panel/server.mjs", "/usr/bin/node-22 /home/u/app/console-core/service/service.mjs", "/usr/bin/node22 /home/u/app/web-panel/server.mjs",
  "node /home/u/app/console-core/pause-cli.mjs notify",
  "node --import /x/hook.mjs -r /x/y.cjs /home/u/app/web-panel/server.mjs", "node -- /home/u/app/web-panel/server.mjs",
  "/home/u/app/desktop/node_modules/electron/dist/electron /home/u/app/desktop",
  "/Users/u/app/desktop/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron /Users/u/app/desktop",
  "/Users/u/Applications/Liver.app/Contents/MacOS/Liver",
];

const LAUNCHERS = [
  "powershell.exe -NoProfile -ExecutionPolicy Bypass -File C:\\app\\agents\\claude\\launch.ps1 -AgentId mail",
  'powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "C:\\my app\\agents\\codex\\launch.ps1" -AgentDir "C:\\x y"',
  "powershell.exe -File C:\\app\\agents\\secretary\\launch-secretary.ps1", "powershell -file C:\\app\\agents\\claude\\old\\launch.ps1",
  'node "C:\\app\\console-host\\start.mjs" --kind claude --agent mail --title x',
  '"C:\\Program Files\\WindowsApps\\Terminal_1\\WindowsTerminal.exe" -w Agents new-tab', "C:\\Program Files\\WindowsApps\\Terminal_1\\WindowsTerminal.exe",
];

const ROLE = "Правишь console-host/start.mjs, C:\\app\\console-host\\start.mjs и web-panel/server.mjs; -File C:\\app\\agents\\claude\\launch.ps1";
const AGENT_WORK = [
  `"C:\\u\\claude.exe" --resume 1 --append-system-prompt "${ROLE}"`,
  `claude --append-system-prompt ${ROLE}`,
  `node /usr/lib/node_modules/claude-code/cli.js --append-system-prompt "${ROLE}"`,
  `"C:\\n\\node.exe" "C:\\app\\claude-router\\router.mjs" "${ROLE}"`,
  "claude --add-dir C:\\app\\install\\setup.mjs", "codex.exe app-server -c x=C:\\app\\panel\\launch-all.ps1",
  "git diff -- web-panel/server.mjs console-host/start.mjs", "git.exe diff C:\\app\\console-host\\start.mjs",
  "node --check console-host/start.mjs", "node -c C:\\app\\web-panel\\server.mjs", 'node -e "x" C:/app/web-panel/server.mjs', "node --eval=1 web-panel/server.mjs",
  "node --test tests/x.mjs web-panel/server.mjs", "node - web-panel/server.mjs", "node /usr/bin/eslint web-panel/server.mjs", "node --import web-panel/server.mjs x.mjs",
  "node C:\\app\\console-core\\pause-cli.mjs status", "nodemon web-panel/server.mjs",
  "node C:\\app\\console-core\\timers.mjs add", "node C:\\app\\console-core\\timers.mjs", "node x-web-panel/server.mjs", "node web-panel/server.mjs.bak",
  'powershell -NoProfile -Command "Get-Content C:\\app\\panel\\launch-all.ps1"', "powershell -c x -File C:\\app\\panel\\launch-all.ps1", "powershell -EncodedCommand AAAA -File C:\\app\\panel\\launch-all.ps1",
  "powershell -File C:\\work\\check.ps1 -File C:\\app\\agents\\claude\\launch.ps1", "powershell -File C:\\work\\check.ps1 C:\\app\\panel\\launch-all.ps1", "powershell C:\\app\\panel\\x.ps1",
  "notepad.exe C:\\Programs\\Liver.exe", "ls /Users/u/Applications/Liver.app/Contents", "tar -cf x.tar WindowsTerminal.exe",
  // Тот же Electron — плашка и печать PDF сессии, чужая программа на Electron с папкой desktop.
  "/app/desktop/node_modules/electron/dist/electron /app/claude-router/computer-overlay.mjs", "/other/electron /home/u/desktop",
  "", '"', '""', "node", "powershell -File",
];

test("службы панели и лаунчеры узнаются по программе и скрипту", () => {
  for (const command of SERVICES) assert.ok(isPanelProcess(command) && !isAgentLauncher(command), command);
  for (const command of LAUNCHERS) assert.ok(isAgentLauncher(command) && !isPanelProcess(command), command);
});

test("путь службы в роли, папке, файле команды или коде — процесс агента, а не служба", () => {
  for (const command of AGENT_WORK) assert.ok(!isPanelProcess(command) && !isAgentLauncher(command), command);
  assert.ok(!isPanelProcess(null) && !isPanelProcess(undefined));
});

test("разбор: слова туда и обратно; скрипт и первое слово за ним", () => {
  for (const list of [["a", "", "b c"], ['x"y', "хвост\\", "a b\\", 'c\\"d', "\\\\s\\p"], ["node", "строка\nдве"]]) assert.deepEqual([...words(joinWords(list))], list);
  assert.deepEqual(launchedBy('node "C:\\a b\\x.mjs" daemon y'), { program: "node", script: "C:/a b/x.mjs", first: "daemon" });
  assert.deepEqual(launchedBy("git diff x.mjs"), { program: "git", script: "", first: "" });
});

test("macOS: путь с пробелом в строке ps — по тому, что лежит на диске; два отдельных слова не склеиваются", () => {
  const disk = new Set(["/Users/u/my", "/Users/u/my app/node", "/Users/u/my app/web-panel/server.mjs", "/bin/eslint", "/Users/u/A B.app/Contents/MacOS/A B"]);
  const quote = (command) => quotePaths(command, (path) => disk.has(path));
  const line = quote("/Users/u/my app/node /Users/u/my app/web-panel/server.mjs --x y");
  assert.equal(line, '"/Users/u/my app/node" "/Users/u/my app/web-panel/server.mjs" --x y');
  assert.ok(isPanelProcess(line));
  assert.equal(quote("/Users/u/A B.app/Contents/MacOS/A B"), '"/Users/u/A B.app/Contents/MacOS/A B"');
  for (const same of ["node /bin/eslint web-panel/server.mjs", "/bin/sh -c echo  a", "claude --append-system-prompt раз два  три", ""]) assert.equal(quote(same), same);
  assert.ok(!isPanelProcess(quote("node /bin/eslint web-panel/server.mjs")));
});
