// Лаунчер агента Claude в режиме «сессия на чат» для Linux и macOS (docs/ПЕРЕНОС.md):
//   node console-core/launch-claude-chats.mjs <id агента>
// Роутер чатов работает в этом же процессе, окна ему не нужно. Общий режим (одна сессия в
// окне) появится на шаге 6. На Windows — agents/claude/launch.ps1; одинаковую спецификацию
// роутера держит tests/Test-AgentConfig.ps1.

import { mkdirSync } from "node:fs";

import { agentGuide, claudeSessionSettings } from "./agent-session.mjs";
import { refuseOnWindows, resolveLaunchAgent, runLauncher, waitForStop, withGuardedLaunch } from "./launcher.mjs";
import { agentStateDir, consoleHome } from "./paths.mjs";
import { securePrivateRoots } from "./private-dirs.mjs";
import { APPROVED_ACCESS, APPROVED_CHATS, setApproved } from "./approved-access.mjs";
import { chooseClaudeModel, switchSessionMode } from "./session-state.mjs";
import { ensureProjectTrusted } from "./workspace-trust.mjs";

/** Проверить агента и собрать настройки сессии. Запреты не собрались — исключение. Ничего не пишет. */
export function prepareClaudeChats(agentId, { env = process.env } = {}) {
  const launch = resolveLaunchAgent(agentId, "claude", { env });
  if (launch.agent.chatRouting?.mode !== "per-chat") {
    throw new Error(`агент ${agentId} в общем режиме: вне Windows пока работает только «сессия на чат»`);
  }
  return { ...launch, stateDir: agentStateDir(agentId, env), baseSettings: claudeSessionSettings(launch.config, agentId, { env }) };
}

/** Спецификация роутера. Токена и владельца в ней нет: токен он читает из .env, владельца — из 2FA. */
export function routerSpec({ agent, project, prompt, stateDir, baseSettings }, { model, accessStatic, env = process.env }) {
  const home = consoleHome(env);
  return {
    version: 1,
    agentId: agent.id,
    displayName: agent.purpose,
    projectId: project.id,
    workDir: project.workDir,
    dataDir: project.dataDir || "",
    stateDir,
    consoleHome: home,
    model,
    // Ступень рассуждения (claude --effort): "" — флага нет, умолчание Claude Code.
    effort: agent.effort ?? "",
    rolePrompt: prompt,
    guide: agentGuide({ engine: "claude", agentId: agent.id, projectId: project.id, projectDir: project.workDir, dataDir: project.dataDir, home, usageHome: home }),
    baseSettings,
    accessStatic,
    chatRouting: agent.chatRouting,
    sessionEnv: {
      AGENT_CONSOLE_AGENT_ID: agent.id, AGENT_CONSOLE_ENGINE: agent.engine, AGENT_CONSOLE_PROJECT_ID: project.id, AGENT_PROJECT_DIR: project.workDir,
      ...(project.dataDir ? { AGENT_PROJECT_DATA_DIR: project.dataDir } : {}),
    },
  };
}

async function routerModule() {
  return import("../claude-router/router.mjs");
}

/** Поднять агента; завершается, когда роутер остановлен. Параметры после env — для проверок. */
export async function launchClaudeChats(agentId, {
  env = process.env, platform = process.platform, loadRouter = routerModule, wait = waitForStop,
  trust = ensureProjectTrusted, log = console.error, ...guardOptions
} = {}) {
  refuseOnWindows("agents/claude/launch.ps1", platform);
  const launch = prepareClaudeChats(agentId, { env });
  const { stateDir } = launch;
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  securePrivateRoots(env, [stateDir]);
  const { readToken, runRouter } = await loadRouter();
  const checks = [{ kind: "claude", id: agentId }, { kind: "claude-chats", id: agentId }];
  await withGuardedLaunch({ ...guardOptions, stateDir, token: readToken(stateDir), checks, env, log }, async ([access, chats]) => {
    setApproved(APPROVED_ACCESS, access, env);
    setApproved(APPROVED_CHATS, chats, env);
    // Без отметки claude ждал бы ответа в диалоге. Сбой запуск не останавливает.
    const trusted = trust({ agentId, env });
    if (!["already", "trusted"].includes(trusted.state)) log(`Доверие к папке проекта: ${trusted.message}`);
    switchSessionMode(stateDir, true);
    const model = chooseClaudeModel(stateDir, launch.agent.defaultModel);
    const router = await runRouter(routerSpec(launch, { model, accessStatic: access.enforced === true, env }), { env });
    await Promise.race([wait(() => router.stop()), router.drained.then(() => router.stop())]);
  });
}

await runLauncher(import.meta.url, "id агента", launchClaudeChats, (id) => ({ kind: "agent", id }));
