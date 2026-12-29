// Запуск супервизора — того, что поднимает агентов, усыпляет, будит и следит.
//
// Супервизор — panel/launch-all.ps1 -Headless: та же логика, что у консольной
// панели, только без экрана. Он единственный на реестр (мьютекс внутри
// launch-all.ps1), поэтому лишний запуск безвреден — второй экземпляр молча
// выходит. Здесь только «поднять, если не поднят».
//
// Почему в два шага (powershell → Start-Process), а не spawn напрямую.
// - Супервизору нужна СВОЯ консоль: агенты — консольные программы, а будильник
//   пишет в буфер ввода их консоли. Start-Process создаёт новую консоль и
//   прячет её окно.
// - spawn без detached кладёт ребёнка в job-объект node, который убивается
//   вместе с node. Сам промежуточный powershell там и остаётся (он живёт
//   секунду), а внука job не держит (SILENT_BREAKAWAY у libuv) — супервизор
//   переживает и веб-сервер, и open.mjs.
// - spawn с detached не годится: powershell без консоли завершался, ничего не
//   запустив (проверено исполнением 31.10.2026).
// Поэтому промежуточный шаг надо ДОЖДАТЬСЯ: выйди node раньше, job убил бы его
// до Start-Process.

import { spawn } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { markSupervisorStarting, readFleetStatus } from "./agent-status.mjs";
import { TextError } from "./i18n.mjs";
import { moveHold } from "./panel-stop-mark.mjs";
import { consoleHome } from "./paths.mjs";
import { securePrivateDir } from "./private-dirs.mjs";
import { windowsPowerShellEnv } from "./winps.mjs";
import { desktopAppEnv, nodeChildEnv, powershellScripts } from "./platform/programs.mjs";
import { windowsProgram } from "./platform/exec-search.mjs";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

export function supervisorScript(root = repoRoot) {
  return join(root, "panel", "launch-all.ps1");
}

function quotePs(value) { return `'${String(value).replace(/'/g, "''")}'`; }

/** Команда PowerShell, поднимающая супервизор в скрытом окне (для -EncodedCommand). */
export function supervisorLaunchCommand(script = supervisorScript()) {
  return [
    "$ErrorActionPreference = 'Stop'",
    "$ProgressPreference = 'SilentlyContinue'",
    `$script = ${quotePs(script)}`,
    "Start-Process -FilePath 'powershell.exe' -WindowStyle Hidden -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ('\"' + $script + '\"'), '-Headless')",
  ].join("; ");
}

/** Окружение без переменных родительской сессии Claude: с ними агент не поднимает канал. */
export function scrubbedEnv(env) {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !/^(CLAUDE|ANTHROPIC)/i.test(name) && name.toUpperCase() !== "MCP_TIMEOUT"));
}

/** Linux и macOS: служба на Node отдельным процессом. Вторая увидит замок и сразу выйдет. */
async function startNodeService({ env, spawnImpl }) {
  const home = consoleHome(env);
  securePrivateDir(home);
  const log = openSync(join(home, "service.log"), "a", 0o600);
  try {
    const child = spawnImpl(process.execPath, [join(repoRoot, "console-core", "service", "service.mjs")], { windowsHide: true,
      detached: true, stdio: ["ignore", log, log], env: nodeChildEnv(scrubbedEnv(env)),
    });
    await new Promise((resolve, reject) => { child.once("spawn", resolve); child.once("error", reject); });
    child.unref();
  } finally { closeSync(log); }
  return "started";
}

/**
 * "running" — уже работает; "started" — запуск отдан; "held" — идёт переезд данных, служба
 * остановлена им нарочно и не поднимается (метка «move», console-core/panel-stop-mark.mjs);
 * исключение — запуск не удался (код промежуточного шага не 0). Исходы различимы.
 */
export async function ensureSupervisor({ env = process.env, spawnImpl = spawn, status = readFleetStatus(env), timeoutMs = 20_000, platform = process.platform, hold = moveHold } = {}) {
  if (status.running) return "running";
  if (hold(env)) return "held";
  const result = await launchSupervisor({ env, spawnImpl, timeoutMs, platform });
  markSupervisorStarting(env);
  return result;
}

async function launchSupervisor({ env, spawnImpl, timeoutMs, platform }) {
  // powershell.exe из PATH есть и в WSL, но это была бы служба другой системы.
  if (!powershellScripts(platform)) return startNodeService({ env, spawnImpl });
  const encoded = Buffer.from(supervisorLaunchCommand(), "utf16le").toString("base64");
  const child = spawnImpl(windowsProgram("powershell.exe"), ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded], {
    stdio: "ignore", windowsHide: true, env: windowsPowerShellEnv(desktopAppEnv(scrubbedEnv(env))),
  });
  const code = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new TextError("registry.supervisor.timeout", { count: Math.round(timeoutMs / 1000) })), timeoutMs);
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
    child.once("exit", (exitCode) => { clearTimeout(timer); resolve(exitCode); });
  });
  if (code !== 0) throw new TextError("registry.supervisor.failed", { code });
  return "started";
}
