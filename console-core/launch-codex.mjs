// Лаунчер агента Codex для Linux и macOS (docs/ПЕРЕНОС.md):
//   node console-core/launch-codex.mjs <id агента>
// На Windows агента поднимает agents/codex/launch.ps1; одинаковое окружение моста держит
// tests/Test-CodexAgents.ps1.
//
// Мост загружается в ЭТОТ процесс, а не запускается отдельным:
// - токена нет в стартовом окружении процесса. На Linux оно видно другим программам
//   пользователя в /proc/<pid>/environ, и удаление переменной его оттуда не убирает;
// - замки живут ровно столько, сколько мост, и сироты после гибели лаунчера не бывает;
// - сигналы остановки получает сам мост.

import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { bundledCodexPath } from "./platform/codex-binary.mjs";
import { agentGuide } from "./agent-session.mjs";
import { readCodexToken } from "./codex-token.mjs";
import { stripBom } from "./fsutil.mjs";
import { isolationLaunchPlan } from "./launch-plan.mjs";
import { refuseOnWindows, resolveLaunchAgent, runLauncher, withGuardedLaunch } from "./launcher.mjs";
import { codexAgentStateDir, consoleHome } from "./paths.mjs";
import { securePrivateRoots } from "./private-dirs.mjs";
import { APPROVED_ACCESS, APPROVED_CHATS, setApproved } from "./approved-access.mjs";
import { perChatAgent } from "./engines.mjs";
import { dropForeignEnv } from "./platform/agent-env.mjs";
import { codexSessionName, createConsoles } from "./platform/consoles.mjs";

const BRIDGE = new URL("../codex-bridge/bridge.mjs", import.meta.url);

/** Проверить агента и собрать всё, что не зависит от доступа. Ничего не пишет. */
export function prepareCodexLaunch(agentId, { env = process.env } = {}) {
  const { config, agent, project, promptFile } = resolveLaunchAgent(agentId, "codex", { env });
  const plan = isolationLaunchPlan(agentId, { env, config });
  if (plan.problems.length && !agent.allowNoIsolation) {
    throw new Error(`изоляция проекта невозможна: ${plan.problems.join("; ")}. Смените песочницу в веб-панели или явно разрешите работу без изоляции`);
  }
  return { agent, project, promptFile, plan, agentDir: codexAgentStateDir(agentId, env) };
}

/**
 * Кто может писать агенту в личку. Звать ПОСЛЕ сверки доступа: она могла вернуть файл к
 * одобренному. Личка пуста, а группы есть — агент только для групп, как агент Claude с тем же
 * access.json: список пуст, мост поднимается. Ни лички, ни групп — слушать некого, отказ.
 */
export function allowedUsers(agentDir) {
  const file = join(agentDir, "access.json");
  const access = existsSync(file) ? JSON.parse(stripBom(readFileSync(file, "utf8"))) : {};
  const users = (Array.isArray(access.allowFrom) ? access.allowFrom : []).map(String).filter((id) => /^\d{1,20}$/.test(id));
  const groups = access.groups && typeof access.groups === "object" && !Array.isArray(access.groups)
    ? Object.keys(access.groups).filter((id) => /^-\d{1,20}$/.test(id)) : [];
  if (!users.length && !groups.length) throw new Error("нет допущенных в access.json: ни лички, ни групп — добавьте Telegram id или группу в веб-панели");
  return users;
}

/** Переменные моста, без токена. Пустая строка — переменной быть не должно. */
export function codexBridgeEnv({ agent, project, promptFile, plan, agentDir }, { users, accessStatic, env = process.env }) {
  const stateDir = join(agentDir, "state");
  const home = consoleHome(env);
  return {
    CODEX_TELEGRAM_STATE_DIR: stateDir,
    // Движок агента под мостом: codex или local (модель на этой машине, сервер моделей).
    CODEX_TELEGRAM_ENGINE: agent.engine,
    CODEX_TELEGRAM_MODEL: agent.defaultModel,
    CODEX_TELEGRAM_EFFORT: agent.effort,
    CODEX_TELEGRAM_WORKSPACE: project.workDir,
    CODEX_TELEGRAM_ROLE_FILE: promptFile,
    CODEX_TELEGRAM_AGENT_NAME: agent.purpose,
    CODEX_TELEGRAM_SANDBOX: agent.sandbox,
    CODEX_TELEGRAM_APPROVAL_POLICY: agent.approvalPolicy,
    CODEX_TELEGRAM_NETWORK_ACCESS: agent.networkAccess ? "true" : "false",
    CODEX_TELEGRAM_ACCESS_FILE: join(agentDir, "access.json"),
    CODEX_TELEGRAM_ACCESS_STATIC: accessStatic ? "1" : "",
    // Пусто у агента только для групп: переменной тогда нет.
    TELEGRAM_ALLOWED_USER_ID: users[0] ?? "",
    CODEX_TELEGRAM_LOG_FILE: join(agentDir, "launch.log"),
    CODEX_AGENT_OWNER: agent.id,
    AGENT_CONSOLE_AGENT_ID: agent.id,
    // Движок сессии: по нему команды владельца отказывают слабой модели (caller.mjs).
    AGENT_CONSOLE_ENGINE: agent.engine,
    AGENT_CONSOLE_PROJECT_ID: project.id,
    AGENT_PROJECT_DIR: project.workDir,
    AGENT_PROJECT_DATA_DIR: project.dataDir || "",
    // Расход — из копии моста: каталог консоли песочнице закрыт (usage-mirror.mjs).
    AGENT_CONSOLE_EXTRA_INSTRUCTIONS: agentGuide({
      engine: "codex", agentId: agent.id, projectId: project.id, projectDir: project.workDir, dataDir: project.dataDir,
      home, usageHome: join(stateDir, "usage"),
    }),
    CODEX_TELEGRAM_USAGE_SOURCE: join(home, "usage.json"),
    CODEX_TELEGRAM_PERMISSIONS: plan.permissionsJson,
    CODEX_TELEGRAM_WRITABLE_ROOTS: plan.writableRootsJson,
    // Группы: адресат, «первый откликнувшийся», сторож петли (docs/ЧАТЫ.md).
    CODEX_TELEGRAM_CHAT_ROUTING: plan.chatRoutingJson,
  };
}

/** Поставить переменные моста. Чужие (от другого агента) снимаются. */
export function applyBridgeEnv(values, token, env = process.env) {
  dropForeignEnv(env);
  for (const [name, value] of Object.entries(values)) {
    if (value) env[name] = value; else delete env[name];
  }
  env.TELEGRAM_BOT_TOKEN = token; // мост забирает и удаляет его первой строкой
}

/**
 * Консоль агента Codex на macOS и Linux — журнал моста в сессии tmux, как окно консоли на
 * Windows (до 16.12.2026 у Codex там консоли не было). Только смотреть: мост с клавиатуры не
 * читает. Сессия закрывается вместе с лаунчером; брошенную прежним запуском — заменяет.
 */
export function openCodexConsole(agentId, logFile, { consoles = createConsoles(), cwd = dirname(logFile), onExit = (fn) => process.once("exit", fn) } = {}) {
  try {
    if (!consoles.available()) return false;
    const name = codexSessionName(agentId);
    consoles.stop(name);
    consoles.start(name, { cwd, command: ["tail", "-n", "200", "-F", logFile] });
    onExit(() => consoles.stop(name));
    return true;
  } catch { return false; } // консоль — удобство, мост работает и без неё
}

/** Поднять агента; завершается вместе с мостом. Параметры после env — для проверок. */
export async function launchCodex(agentId, {
  env = process.env, platform = process.platform, codexPath = bundledCodexPath(),
  loadBridge = () => import(BRIDGE.href), log = console.error, openConsole = openCodexConsole, ...guardOptions
} = {}) {
  refuseOnWindows("agents/codex/launch.ps1", platform);
  const launch = prepareCodexLaunch(agentId, { env });
  if (!existsSync(codexPath)) throw new Error(`нет Codex для моста: ${codexPath}. Выполните npm ci в codex-bridge`);
  const { agentDir, plan } = launch;
  mkdirSync(join(agentDir, "state"), { recursive: true, mode: 0o700 });
  securePrivateRoots(env, [agentDir]);
  const token = readCodexToken(agentDir, { env });
  // «Сессия на чат»: профили чатов (chats.json) — под той же сверкой 2FA, что у агента Claude.
  const perChat = perChatAgent(launch.agent);
  const checks = [{ kind: "codex-registry", id: agentId }, ...(perChat ? [{ kind: "claude-chats", id: agentId }] : [])];
  await withGuardedLaunch({ ...guardOptions, stateDir: agentDir, token, checks, env, log }, async ([access, chats]) => {
    for (const text of [...plan.problems, ...plan.warnings]) log(`Изоляция: ${text}`);
    const users = allowedUsers(agentDir);
    applyBridgeEnv(codexBridgeEnv(launch, { users, accessStatic: access.enforced, env }), token, env);
    setApproved(APPROVED_ACCESS, access, env);
    if (perChat) setApproved(APPROVED_CHATS, chats, env); else delete env[APPROVED_CHATS];
    openConsole(agentId, env.CODEX_TELEGRAM_LOG_FILE);
    await loadBridge();
  });
}

await runLauncher(import.meta.url, "id агента", launchCodex, (id) => ({ kind: "agent", id }));
