// Общее для лаунчеров Linux и macOS (launch-codex, launch-claude-chats, launch-secretary):
// проверка агента, порядок «замок → сверка доступа → работа» и завершение. Правила
// безопасности запуска живут здесь в одном экземпляре (docs/ПЕРЕНОС.md).

import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { AgentAlreadyRunningError, acquireAgentLease } from "./agent-lease.mjs";
import { AGENT_MARKER, agentMarker, reapMarked } from "./agent-reap.mjs";
import { loadConfig } from "./config.mjs";
import { engineOf, isEngine } from "./engines.mjs";
import { stripBom } from "./fsutil.mjs";
import { enforceAtLaunch } from "./guard.mjs";
import { idProblem } from "./ids.mjs";
import { configPath, resolveFromHome } from "./paths.mjs";
import { dropForeignEnv } from "./platform/agent-env.mjs";
import { powershellScripts } from "./platform/programs.mjs";

/** На Windows замки другие (мьютексы), и два лаунчера не увидели бы друг друга. */
export function refuseOnWindows(script, platform = process.platform) {
  if (powershellScripts(platform)) throw new Error(`на Windows этого агента поднимает ${script}`);
}

/** Агент реестра, годный к запуску: {config, agent, project, promptFile, prompt}. Ничего не пишет. */
export function resolveLaunchAgent(agentId, engine, { env = process.env } = {}) {
  const problem = idProblem(agentId);
  if (problem) throw new Error(problem);
  const config = loadConfig(configPath(env));
  const agent = config?.agents.find((a) => a.id === agentId);
  if (!agent) throw new Error(`в реестре нет агента ${agentId}`);
  // Лаунчер — ведущего (harness): агента на локальной модели поднимает лаунчер Codex.
  if (!isEngine(agent.engine) || engineOf(agent.engine).harness !== engineOf(engine).harness) throw new Error(`агент ${agentId} — не ${engineOf(engine).label} (${agent.engine})`);
  if (!agent.enabled) throw new Error(`агент ${agentId} выключен в реестре`);
  const project = config.projects.find((p) => p.id === agent.project);
  if (!project?.workDir || !existsSync(project.workDir) || !statSync(project.workDir).isDirectory()) {
    throw new Error(`нет рабочей папки проекта: ${project?.workDir || "(не задана)"}`);
  }
  const promptFile = resolveFromHome(agent.promptFile, env);
  const prompt = existsSync(promptFile) ? stripBom(readFileSync(promptFile, "utf8")).trim() : "";
  if (!prompt) throw new Error(`нет роли агента: ${promptFile}`);
  return { config, agent, project, promptFile, prompt };
}

/**
 * Занять каталог и бота, сверить доступ с одобренным и только потом работать.
 * Сверка — под замком: она может вернуть файл к одобренному. checks — что сверять:
 * [{kind, id, dir?}]; body получает решения в том же порядке. Отказ любой сверки —
 * отказ запуска. Замок освобождается на любом исходе.
 */
export async function withGuardedLaunch({ stateDir, token, checks, env = process.env, acquire = acquireAgentLease, enforce = enforceAtLaunch, log = console.error, reap = reapOwn }, body) {
  if (!token) throw new Error("нет токена бота — задайте его в веб-панели");
  const lease = await acquire(stateDir, token);
  try {
    const decisions = [];
    for (const { kind, id, dir = "" } of checks) {
      const decision = await enforce(kind, id, { env, dir, token });
      if (decision?.start !== true) throw new Error(`доступ: ${decision?.message ?? "сверка не ответила"}`);
      if (!["approved", "off"].includes(decision.state)) log(`Доступ: ${decision.message}`);
      decisions.push(decision);
    }
    return await body(decisions);
  } finally {
    // Процессы агента, пережившие его (двойной fork, `nohup … &`), — под замком: следующий
    // экземпляр того же агента ещё не поднят, и его процессы с той же меткой не тронуты.
    try { await reap(env, log); } catch (error) { log(`уборка процессов агента: ${error.message}`); }
    await lease.release();
  }
}

/** Убрать процессы со своей меткой (agent-reap.mjs); её ставят служба и runLauncher. */
async function reapOwn(env, log) {
  const marker = env[AGENT_MARKER];
  if (marker) await reapMarked(marker, { env, roots: [process.pid], log });
}

/** Дождаться сигнала остановки и мягко остановиться; повторный сигнал ничего не ломает. */
export function waitForStop(stop, { source = process } = {}) {
  return new Promise((done, fail) => {
    let stopping = false;
    const onSignal = () => {
      if (stopping) return;
      stopping = true;
      Promise.resolve().then(stop).then(done, fail);
    };
    for (const signal of ["SIGINT", "SIGTERM"]) source.on(signal, onSignal);
  });
}

const realPath = (path) => { try { return realpathSync.native(path); } catch { return null; } };

/**
 * Лаунчер мог подняться не службой, а из сессии другого агента: её токен и настройки — прочь, метка
 * процессов — своя, иначе уборка сняла бы процессы того агента. Имя, негодное для метки, — без неё.
 */
export function claimLauncherEnv(target, env = process.env) {
  dropForeignEnv(env);
  delete env[AGENT_MARKER];
  try { env[AGENT_MARKER] = agentMarker(target); } catch { /* уборка держится на группе процессов, как у службы */ }
}

/**
 * Запуск из командной строки: один аргумент (пустое имя — без него), понятная причина отказа. При
 * import — ничего. target(аргумент) — чей это лаунчер, { kind, id }; у службы его нет.
 */
export async function runLauncher(moduleUrl, argument, launch, target = null) {
  const file = fileURLToPath(moduleUrl);
  if (!process.argv[1] || realPath(process.argv[1]) !== realPath(file)) return;
  try {
    if (process.argv.length !== (argument ? 3 : 2)) throw new Error(`использование: node ${file}${argument ? ` <${argument}>` : ""}`);
    if (target) claimLauncherEnv(target(process.argv[2]));
    await launch(process.argv[2]);
    process.exit(0);
  } catch (error) {
    console.error(`${argument ? "Агент не запущен" : "Служба остановилась"}: ${error.message}`);
    // Уже работает — не сбой: службе незачем поднимать его снова.
    process.exit(error instanceof AgentAlreadyRunningError ? 0 : 1);
  }
}
