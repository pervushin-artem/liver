// Запуск агента в консоли внутри Liver (Windows): `node console-host/start.mjs --kind claude
// --agent <id> [--title <заголовок>]`. Запускает супервизор (panel/launch-all.ps1,
// Start-AgentTabs) вместо вкладки Windows Terminal.
//
// Что запустить, держатель решает сам: лаунчер — из этого репозитория по виду агента,
// аргументы — только id агента (или каталог агента старой схемы Codex). Готовую команду
// снаружи он не принимает ни аргументами, ни по каналу.
//
// Коды выхода ДО запуска агента — «точно не запущен», супервизор тогда открывает прежнюю
// вкладку Windows Terminal:
//   2 — неверные аргументы; 3 — библиотеки консолей не установлены или не грузятся;
//   4 — держатель этого агента уже работает; 5 — не открылся канал или псевдоконсоль.
// После запуска код выхода — код лаунчера агента.

import { createHash } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { runtimeDir as panelRuntimeDir } from "../console-core/agent-status.mjs";
import { windowsProgram } from "../console-core/platform/exec-search.mjs";
import { windowsPowerShellEnv } from "../console-core/winps.mjs";
import { createHolder, STATUS_FILE } from "./holder.mjs";
import { connectHolder, readHolderStatus } from "./client.mjs";
import { loadRuntime, runtimeName } from "./runtime.mjs";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const LAUNCHERS = {
  claude: join(REPO, "agents", "claude", "launch.ps1"),
  codex: join(REPO, "agents", "codex", "launch.ps1"),
  "codex-legacy": join(REPO, "agents", "codex", "launch-telegram-agent.ps1"),
};
const AGENT_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const EXIT = { usage: 2, runtime: 3, running: 4, holder: 5 };

/** Каталог держателя: <панель>/runtime/consoles/<вид>-<id или хэш каталога>. */
export function consoleDir(kind, agent, env = process.env) {
  const name = kind === "codex-legacy" ? createHash("sha256").update(resolve(agent).toLowerCase()).digest("hex").slice(0, 16) : agent;
  return join(panelRuntimeDir(env), "consoles", `${kind}-${name}`);
}

export function parseArgs(argv) {
  const value = (flag) => { const i = argv.indexOf(flag); return i >= 0 ? argv[i + 1] : undefined; };
  const kind = value("--kind"), agent = value("--agent"), title = value("--title");
  if (!LAUNCHERS[kind]) return null;
  if (kind === "codex-legacy") {
    if (!agent || !isAbsolute(agent) || !existsSync(agent) || !statSync(agent).isDirectory()) return null;
  } else if (!AGENT_ID.test(String(agent ?? ""))) return null;
  return { kind, agent, title: typeof title === "string" ? title.slice(0, 120) : agent };
}

/** Команда лаунчера — та же, что была во вкладке Windows Terminal. */
export function launchSpec({ kind, agent, title }, env = process.env) {
  const flag = kind === "codex-legacy" ? "-AgentDir" : "-AgentId";
  return {
    file: windowsProgram("powershell.exe", { env }),
    args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", LAUNCHERS[kind], flag, agent],
    cwd: REPO,
    // Лаунчер в консоли Liver не ждёт Enter после отказа (Wait-LauncherExit). Без PSModulePath
    // от PowerShell 7 (console-core/winps.mjs).
    env: windowsPowerShellEnv({ ...scrubbedEnv(env), AGENT_CONSOLE_HOSTED: "1" }),
    title,
  };
}

/** Окружение без переменных сессии Claude — как Start-ScrubbedProcess в launch-all.ps1:
 * унаследованные CLAUDE_* и ANTHROPIC_* делают агента «дочерней сессией» без канала. */
export function scrubbedEnv(env) {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !/^(CLAUDE|ANTHROPIC)/i.test(name) && name.toUpperCase() !== "MCP_TIMEOUT"));
}

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (error) { return error.code === "EPERM"; } };

/**
 * Прежний держатель ещё отвечает — ждём, пока уйдёт, до waitMs. При перезапуске лаунчер
 * агента доживает секунды после остановки (журнал, уборка), а держатель — вместе с ним:
 * новый держатель, сразу увидев его, отвечал «уже работает», и перезапуск оставлял агента
 * выключенным (19.12.2026). Настоящий дубль сюда не доходит: живой экземпляр держит замок,
 * и супервизор отказывает раньше (Start-AgentFromRow).
 */
export async function previousHolderStays(existing, { waitMs = 8000, stepMs = 200, isAlive = alive, connect = connectHolder } = {}) {
  const deadline = Date.now() + waitMs;
  for (;;) {
    if (!isAlive(existing.pid)) return false;
    if (Date.now() >= deadline) {
      const client = await connect(existing, { timeoutMs: 3000 }).catch(() => null);
      if (client) client.close();
      return Boolean(client);
    }
    await new Promise((r) => setTimeout(r, stepMs));
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (!options) { process.stderr.write("usage: start.mjs --kind claude|codex|codex-legacy --agent <id|dir> [--title T]\n"); process.exit(EXIT.usage); }
  let runtime;
  try { runtime = loadRuntime(); } catch (error) { process.stderr.write(`${error.message}\n`); process.exit(EXIT.runtime); }
  const dir = consoleDir(options.kind, options.agent);
  // Работает ли уже держатель этого агента — по ответу его канала, а не по pid: файл убитого
  // держателя остаётся, и его pid мог достаться другому процессу.
  const existing = readHolderStatus(join(dir, STATUS_FILE));
  if (existing && await previousHolderStays(existing)) process.exit(EXIT.running);
  const holder = createHolder({
    agentId: options.agent, statusDir: dir, spec: launchSpec(options), runtime, runtimeName: runtimeName(),
    // ConPTY держит цикл событий и после выхода программы — завершаемся сами.
    onExit: (code) => setTimeout(() => process.exit(Number.isInteger(code) ? code : 1), 200),
  });
  for (const signal of ["SIGINT", "SIGTERM", "SIGBREAK"]) process.on(signal, () => { holder.kill(); });
  // Канал или псевдоконсоль не открылись — агент точно не запущен (код «до запуска»).
  try { await holder.ready; } catch (error) { process.stderr.write(`${error.stack ?? error}\n`); process.exit(EXIT.holder); }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => { process.stderr.write(`${error.stack ?? error}\n`); process.exit(1); });
}
