// Лаунчеры агентов на Windows и договор с держателем консоли (console-host/start.mjs): что
// запускается для агента каждого вида, где держатель пишет о себе и что значат его коды выхода.
// Зовут обе стороны — запуск (platform/agent-launch-win.mjs) и сам держатель. То же у супервизора
// PowerShell — panel/supervisor-launch.ps1; строки сверяет tests/test-platform-agent-launch.mjs.

import { createHash } from "node:crypto";
import { dirname, join, resolve, win32 } from "node:path";
import { fileURLToPath } from "node:url";

import { runtimeDir } from "./agent-status.mjs";

export const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** Виды агентов, у которых есть консоль: вкладка, держатель или окно. */
const CONSOLE_KINDS = {
  claude: { script: ["agents", "claude", "launch.ps1"], flag: "-AgentId" },
  codex: { script: ["agents", "codex", "launch.ps1"], flag: "-AgentId" },
  "codex-legacy": { script: ["agents", "codex", "launch-telegram-agent.ps1"], flag: "-AgentDir" },
};
const SECRETARY = { script: ["agents", "secretary", "launch.ps1"], flag: "-AgentDir" };

export const hasConsole = (kind) => Object.hasOwn(CONSOLE_KINDS, kind);

/** Полный путь лаунчера; вид, которого нет, — null. */
export function launcherScript(kind, root = REPO) {
  const row = kind === "secretary" ? SECRETARY : hasConsole(kind) ? CONSOLE_KINDS[kind] : null;
  return row && win32.join(root, ...row.script);
}

/**
 * Агент, как он идёт в командную строку. Каталог старой схемы Codex — без косых в конце (кроме
 * корня диска): Windows Terminal собирает строку вкладки заново и ставит кавычки, не удваивая косые, —
 * последняя съела бы кавычку.
 */
export const agentArgument = (kind, agent) => (kind === "codex-legacy" && agent.length > 3 ? agent.replace(/[\\/]+$/, "") : agent);

/** Аргументы powershell.exe для лаунчера: agent — id, у секретаря и старой схемы Codex — каталог. */
export function launcherArgs(kind, agent, root = REPO) {
  const script = launcherScript(kind, root);
  if (kind === "secretary") return ["-NoProfile", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-File", script, SECRETARY.flag, agent, "-Background"];
  return ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script, CONSOLE_KINDS[kind].flag, agentArgument(kind, agent)];
}

export const holderScript = (root = REPO) => win32.join(root, "console-host", "start.mjs");

/** Каталог держателя: <панель>/runtime/consoles/<вид>-<id или хэш каталога>. */
export function holderDir(kind, agent, env = process.env) {
  const name = kind === "codex-legacy" ? createHash("sha256").update(resolve(agent).toLowerCase()).digest("hex").slice(0, 16) : agent;
  return join(runtimeDir(env), "consoles", `${kind}-${name}`);
}

/** Файл держателя в его каталоге: { pid, … } — пишет, когда агент запущен. */
export const HOLDER_STATUS_FILE = "holder.json";

/**
 * Коды выхода держателя. ended — агент запускался и вышел (его собственный код не важен: причина — в
 * журнале лаунчера); running — работает прежний держатель. Остальное — агент не запущен: usage,
 * runtime, holder и любой другой код — так выходит держатель, который упал сам (ошибка загрузки
 * модуля — 1). Упавший уже после запуска унёс агента с собой: консоль закрылась.
 */
export const HOLDER_EXIT = { ended: 0, usage: 2, runtime: 3, running: 4, holder: 5 };

export const holderNotStarted = (code) => code !== HOLDER_EXIT.ended && code !== HOLDER_EXIT.running;
