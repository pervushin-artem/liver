// Запуск агента в консоли внутри Liver (Windows): `node console-host/start.mjs --kind claude
// --agent <id> [--title <заголовок>]`. Запускает супервизор (panel/supervisor-launch.ps1,
// Start-ConsoleHolder) вместо вкладки Windows Terminal.
//
// Что запустить, держатель решает сам: лаунчер — из этого репозитория по виду агента,
// аргументы — только id агента (или каталог агента старой схемы Codex). Готовую команду
// снаружи он не принимает ни аргументами, ни по каналу.
//
// Коды выхода (кроме 0 и 4 — «агент не запущен»: супервизор сообщает об этом, а вкладку сам не
// открывает):
//   0 — агент запускался и вышел;
//   2 — неверные аргументы; 3 — библиотеки консолей не установлены или не грузятся;
//   4 — держатель этого агента уже работает; 5 — не открылся канал или псевдоконсоль.
// Прочее — держатель упал сам (ошибка загрузки модуля — 1). Виды, каталог и коды —
// console-core/agent-launchers.mjs.

import { existsSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { HOLDER_EXIT as EXIT, REPO, hasConsole, holderDir, launcherArgs } from "../console-core/agent-launchers.mjs";
import { windowsProgram } from "../console-core/platform/exec-search.mjs";
import { pidAlive } from "../console-core/platform/processes.mjs";
import { scrubbedEnv } from "../console-core/platform/agent-env.mjs";
import { desktopAppEnv } from "../console-core/platform/programs.mjs";
import { windowsPowerShellEnv } from "../console-core/winps.mjs";
import { createHolder, STATUS_FILE } from "./holder.mjs";
import { connectHolder, readHolderStatus } from "../console-core/holder-client.mjs";
import { loadRuntime, runtimeName } from "./runtime.mjs";

const AGENT_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;

export function parseArgs(argv) {
  const value = (flag) => { const i = argv.indexOf(flag); return i >= 0 ? argv[i + 1] : undefined; };
  const kind = value("--kind"), agent = value("--agent"), title = value("--title");
  if (!hasConsole(kind)) return null;
  if (kind === "codex-legacy") {
    if (!agent || !isAbsolute(agent) || !existsSync(agent) || !statSync(agent).isDirectory()) return null;
  } else if (!AGENT_ID.test(String(agent ?? ""))) return null;
  return { kind, agent, title: typeof title === "string" ? title.slice(0, 120) : agent };
}

/** Команда лаунчера — та же, что была во вкладке Windows Terminal. */
export function launchSpec({ kind, agent, title }, env = process.env) {
  return {
    file: windowsProgram("powershell.exe", { env }),
    args: launcherArgs(kind, agent),
    cwd: REPO,
    // Лаунчер в консоли Liver не ждёт Enter после отказа (Wait-LauncherExit). Без PSModulePath
    // от PowerShell 7 (console-core/winps.mjs) и без переменной, с которой сам держатель идёт на Electron.
    env: windowsPowerShellEnv({ ...desktopAppEnv(scrubbedEnv(env)), AGENT_CONSOLE_HOSTED: "1" }),
    title,
  };
}

/**
 * Прежний держатель ещё отвечает — ждём, пока уйдёт, до waitMs. При перезапуске лаунчер
 * агента доживает секунды после остановки (журнал, уборка), а держатель — вместе с ним:
 * новый держатель, сразу увидев его, отвечал «уже работает», и перезапуск оставлял агента
 * выключенным (19.12.2026). Настоящий дубль сюда не доходит: живой экземпляр держит замок,
 * и супервизор отказывает раньше (Start-AgentFromRow).
 */
export async function previousHolderStays(existing, { waitMs = 8000, stepMs = 200, isAlive = pidAlive, connect = connectHolder } = {}) {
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
  const dir = holderDir(options.kind, options.agent);
  // Работает ли уже держатель этого агента — по ответу его канала, а не по pid: файл убитого
  // держателя остаётся, и его pid мог достаться другому процессу.
  const existing = readHolderStatus(join(dir, STATUS_FILE));
  if (existing && await previousHolderStays(existing)) process.exit(EXIT.running);
  const holder = createHolder({
    agentId: options.agent, statusDir: dir, spec: launchSpec(options), runtime, runtimeName: runtimeName(),
    // ConPTY держит цикл событий и после выхода программы — завершаемся сами.
    onExit: () => setTimeout(() => process.exit(EXIT.ended), 200),
  });
  for (const signal of ["SIGINT", "SIGTERM", "SIGBREAK"]) process.on(signal, () => { holder.kill(); });
  // Канал или псевдоконсоль не открылись — агент точно не запущен (код «до запуска»).
  try { await holder.ready; } catch (error) { process.stderr.write(`${error.stack ?? error}\n`); process.exit(EXIT.holder); }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => { process.stderr.write(`${error.stack ?? error}\n`); process.exit(1); });
}
