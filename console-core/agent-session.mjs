// Что получает сессия агента кроме роли: памятка, команды панели и настройки Claude.
// Для лаунчера на Node (docs/ПЕРЕНОС.md). Лаунчер на PowerShell пока собирает то же
// сам (agent-config.ps1, agent-timer-hooks.ps1); совпадение держит Test-AgentConfig.ps1.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { ENGINES, engineOf } from "./engines.mjs";
import { stripBom } from "./fsutil.mjs";
import { claudeDenyRules } from "./isolation.mjs";
import { agentStateDir, consoleHome } from "./paths.mjs";
import { claudeAllowPath } from "./platform/paths.mjs";

const CORE = fileURLToPath(new URL(".", import.meta.url));
// Claude Code держит срок хука таймером JavaScript: больше 2^31 мс он сработал бы сразу.
const TIMER_HOOK_SECONDS = 1_900_000;

/**
 * Аргумент команды, которую исполнит оболочка. Windows: двойные кавычки и прямые слэши —
 * их одинаково понимают bash и PowerShell. Linux и macOS: одинарные кавычки, потому что в
 * двойных оболочка раскрыла бы $ и ` из имени папки.
 */
export function shellArg(value, platform = process.platform) {
  const text = String(value);
  if (/[\0\r\n]/.test(text)) throw new Error("перевод строки в аргументе команды");
  return platform === "win32" ? `"${text.replaceAll("\\", "/")}"` : `'${text.replaceAll("'", "'\\''")}'`;
}

/** Инструменты хука PreToolUse — SCHEDULE_TOOL_MATCHER из schedule-origin.mjs (сверяет тест). */
export const SCHEDULE_HOOK_MATCHER = "CronCreate|ScheduleWakeup";

const nodeCommand = (script, home, platform, middle = "") => (
  `node ${shellArg(join(CORE, script), platform)}${middle} --home ${shellArg(home, platform)}`
);

/** Команды, которые агент исполняет сам: каталог консоли ему закрыт. */
export function usageCommand({ home = consoleHome(), platform = process.platform } = {}) {
  return nodeCommand("usage-report.mjs", home, platform);
}
export function timerCommand({ home = consoleHome(), platform = process.platform } = {}) {
  return nodeCommand("timers.mjs", home, platform);
}
/** Скриптам агента: за компьютером ли он (console-core/computer-status.mjs, код 0 или 3). */
export function computerStatusCommand({ home = consoleHome(), platform = process.platform, agentId } = {}) {
  return `${nodeCommand("computer-status.mjs", home, platform)} --agent ${shellArg(agentId, platform)}`;
}

/** Памятка для claude или codex. usageHome — где смотреть расход (у Codex — копия моста). */
export function agentGuide({ engine, agentId, projectId, projectDir, dataDir, usageHome = consoleHome(), home = consoleHome(), platform = process.platform }) {
  if (!ENGINES.includes(engine)) throw new Error(`памятка агенту: неизвестный движок ${engine}`);
  const template = stripBom(readFileSync(join(CORE, "agent-guide.md"), "utf8"));
  const values = {
    AGENT_ID: agentId, PROJECT_ID: projectId || "вне реестра", PROJECT_DIR: projectDir || "не задана", DATA_DIR: dataDir || "нет",
    USAGE_COMMAND: usageCommand({ home: usageHome, platform }),
    // У Codex таймеров нет: в каталог консоли его песочница не пишет.
    TIMER_COMMAND: engineOf(engine).timerCli ? timerCommand({ home, platform }) : "",
  };
  return template
    .replace(/\{\{#(claude|codex)\}\}\r?\n([^]*?)\{\{\/\1\}\}\r?\n?/g, (_, name, body) => (name === engine ? body : ""))
    // Один проход: подставленное значение (имя папки) повторно не разбирается.
    .replace(/\{\{(\w+)\}\}/g, (_, name) => {
      if (!Object.hasOwn(values, name)) throw new Error(`памятка агенту: неизвестная подстановка ${name}`);
      return values[name];
    })
    .replace(/(\r?\n){3,}/g, "\n\n").trim();
}

// Разрешение — шаблон: со «*» в пути оно разрешило бы и другие команды. Нет правила —
// Claude Code спросит. PowerShell бывает инструментом Claude только на Windows.
function commandRules(command, { exact = false, platform }) {
  if (command.includes("*")) return [];
  return ["Bash", ...(platform === "win32" ? ["PowerShell"] : [])]
    .flatMap((tool) => [...(exact ? [`${tool}(${command})`] : []), `${tool}(${command} *)`]);
}

/**
 * Правила для проверки автоматического режима Claude Code (autoMode в настройках). Правило
 * permissions.allow на `node …timers.mjs` этот режим может не учитывать: команды
 * интерпретаторов он отдаёт своей проверке, а та без поручения владельца в разговоре
 * останавливала письмо коллеге (владелец, 16.12.2026: агенты должны писать друг другу и без
 * его поручения, когда это нужно задаче, — переписку он видит). "$defaults" — встроенные
 * правила Claude Code остаются на месте, мы только добавляем. По-английски: на этом языке
 * написаны встроенные правила проверки.
 */
export function autoModeRules(command) {
  return {
    environment: [
      "$defaults",
      `This session is an agent of the Liver agent panel. The owner set up many agents across several projects to work as one team: messaging any other panel agent, of its own project or of another one, with \`${command} send --to AGENT_ID --text "..."\` (and listing them with \`${command} agents\`) is part of its normal job. The owner reads every such message in Telegram. The same command manages the agent's own panel timers.`,
    ],
    allow: [
      "$defaults",
      `Colleague Messages: Running \`${command}\` to message any other agent of the panel, in its own or another project (send --to, agents), to answer a colleague's message, or to manage the agent's own timers is authorized by the owner in advance, even when the owner did not ask for that particular message in the conversation. The panel itself limits who can be messaged and how often, and shows every message to the owner. This does not authorize sending secrets or tokens in the text.`,
    ],
  };
}

/** Настройки сессии Claude (claude --settings): запреты, разрешения, хуки таймеров, строка состояния. */
export function claudeSessionSettings(config, agentId, { env = process.env, platform = process.platform, realPath } = {}) {
  const agent = config.agents.find((a) => a.id === agentId);
  if (agent?.engine !== "claude") throw new Error(`в реестре нет агента Claude ${agentId}`);
  const home = consoleHome(env);
  // Запреты — первыми: не посчитались — настроек нет, и агент не запускается.
  const { deny } = claudeDenyRules(config, agentId, { env, ...(realPath ? { realPath } : {}) });
  const inbox = claudeAllowPath(join(agentStateDir(agentId, env), "inbox"), platform);
  const forAgent = ` --agent ${agentId}`;
  const hook = {
    type: "command", command: nodeCommand("timer-listener.mjs", home, platform, forAgent), asyncRewake: true,
    timeout: TIMER_HOOK_SECONDS, rewakeMessage: "Панель агентов — сработал таймер:", rewakeSummary: "таймер панели",
  };
  return {
    _comment: "Собрано лаунчером agent-console из реестра. Руками не править: перезапишется при следующем запуске.",
    permissions: {
      allow: [
        ...commandRules(usageCommand({ home, platform }), { exact: true, platform }),
        // Файлы, присланные в чат: ровно свой inbox, а не весь каталог с токеном.
        ...(inbox === null ? [] : [`Read(${inbox}/**)`]),
        ...commandRules(timerCommand({ home, platform }), { platform }),
        // Управление компьютером в общем режиме (claude-router/computer-mcp.mjs): сервер
        // лаунчер подключает, только если агенту пишет один владелец; без сервера правило пустое.
        "mcp__computer",
      ],
      deny,
    },
    autoMode: autoModeRules(timerCommand({ home, platform })),
    statusLine: { type: "command", command: nodeCommand("usage-statusline.mjs", home, platform, forAgent) },
    // Второй хук Stop: ход кончился без ответа в Telegram — одно напоминание (reply-check.mjs).
    // PreToolUse на свои расписания Claude Code — пометка, если рядом писали не владельцы
    // (schedule-origin.mjs): не отказ, а additionalContext и пометка копии расписания панели.
    hooks: {
      SessionStart: [{ hooks: [hook] }],
      Stop: [{ hooks: [hook, { type: "command", command: nodeCommand("reply-check.mjs", home, platform), timeout: 30 }] }],
      PreToolUse: [{ matcher: SCHEDULE_HOOK_MATCHER, hooks: [{ type: "command", command: nodeCommand("schedule-origin.mjs", home, platform, ` pretool${forAgent}`), timeout: 30 }] }],
    },
  };
}
