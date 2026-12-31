// Лаунчер агента Claude в общем режиме для Linux и macOS (docs/ПЕРЕНОС.md):
//   node console-core/launch-claude-shared.mjs <id агента>
// Одна сессия на агента с плагином Telegram, как agents/claude/launch.ps1 на Windows.
// Claude Code — программа с экраном, поэтому она живёт в консоли tmux
// (platform/consoles.mjs), а этот процесс держит замок агента, присматривает за консолью
// и пишет её состояние для службы:
// - состояние (работает / простаивает / сбой API / нужен вход) — по транскрипту сессии,
//   в shared/status.json; служба показывает его как у моста Codex;
// - будильник: сессию оборвала ошибка API — набрать в консоль просьбу продолжить
//   (ps.wake.message на языке панели), не больше трёх раз за полосу сбоя; разлогин — только
//   когда вход восстановлен (файл входа записан позже ошибки);
// - остановка: сигнал службы закрывает консоль, claude получает SIGHUP;
// - сон: служба кладёт shared/stop.request — консоль закрывается, если агент всё ещё
//   простаивает; занят — просьба снимается, в ответ shared/stop.deferred (служба снимает
//   отметку «спит» и попросит снова после простоя).

import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { agentGuide, claudeSessionSettings } from "./agent-session.mjs";
import { APPROVED_ACCESS, setApproved } from "./approved-access.mjs";
import { claudeEffortArgs, effortRejected, withoutEffort } from "./claude-models.mjs";
import { computerAccess } from "./computer-access.mjs";
import { readTotpConfig } from "./guard.mjs";
import { readBotToken } from "./envfile.mjs";
import { writeFileAtomic } from "./fsutil.mjs";
import { pidAlive } from "./platform/processes.mjs";
import { FALLBACK, readLanguage, translator } from "./i18n.mjs";
import { refuseOnWindows, resolveLaunchAgent, runLauncher, waitForStop, withGuardedLaunch } from "./launcher.mjs";
import { agentStateDir, consoleHome } from "./paths.mjs";
import { createConsoles, sessionName } from "./platform/consoles.mjs";
import { patchPluginServer } from "./plugin-reply-patch.mjs";
import { securePrivateRoots } from "./private-dirs.mjs";
import { chooseClaudeModel, claudeProjectsRoot, resolveClaudeSession, switchSessionMode } from "./session-state.mjs";
import { claudeLoginAt, createWakePlan, findTranscript, loginRenewedAfter, tailLines, transcriptActivity } from "./transcript-activity.mjs";
import { limitActive } from "./usage-limit.mjs";
import { ensureProjectTrusted, isAgentWorkDirTrusted } from "./workspace-trust.mjs";
import { authCachePath, clearChannelAuthVeto } from "./channel-veto.mjs";
import { STOP_DEFERRED_FILE, STOP_REQUEST_FILE } from "./stop-request.mjs";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");
const SHIM = join(REPO, "console-core", "claude-shim.mjs");
/** Текст будильника на языке панели: его набирают в консоль агента. */
export const wakeMessage = (env = process.env) => translator(readLanguage(env) ?? FALLBACK)("ps.wake.message");
const CHANNEL = "plugin:telegram@claude-plugins-official";
const WAKE_MAX = 3;

/** Проверить агента и собрать настройки сессии. Ничего не пишет. */
export function prepareClaudeShared(agentId, { env = process.env } = {}) {
  const launch = resolveLaunchAgent(agentId, "claude", { env });
  if (launch.agent.chatRouting?.mode === "per-chat") throw new Error(`агент ${agentId} в режиме «сессия на чат»: его поднимает launch-claude-chats.mjs`);
  return { ...launch, stateDir: agentStateDir(agentId, env), settings: claudeSessionSettings(launch.config, agentId, { env }) };
}

// Без снимка промпта продолженный разговор получает нынешние памятку и описания инструментов,
// а не те, с которыми он когда-то начался (docs/ЧАТЫ.md, A15 и A19).
const FRESH_PROMPT = ["--system-prompt-snapshot", "off"];

/** Командная строка claude — как у лаунчера Windows: роль, сессия, настройки, памятка, браузер, модель, ступень, канал. */
export function sharedCommand({ agent, project, prompt }, { session, settingsFile, model, mcpFile = null, env = process.env }) {
  const home = consoleHome(env);
  const guide = agentGuide({ engine: "claude", agentId: agent.id, projectId: project.id, projectDir: project.workDir, dataDir: project.dataDir, home, usageHome: home });
  return ["claude", prompt, ...session.args, "--settings", settingsFile, "--append-system-prompt", guide, ...FRESH_PROMPT,
    agent.browser ? "--chrome" : "--no-chrome", ...(mcpFile ? ["--mcp-config", mcpFile] : []), "--model", model, ...claudeEffortArgs(agent.engine, agent.effort), "--channels", CHANNEL];
}

/** Окружение claude: служебное — по решению сверки доступа, а не по наследству. */
export function sharedEnv({ agent, project, stateDir }, { access, computer = null, env = process.env }) {
  const out = { ...env, TELEGRAM_STATE_DIR: stateDir, AGENT_CONSOLE_AGENT_ID: agent.id, AGENT_CONSOLE_ENGINE: agent.engine, AGENT_CONSOLE_PROJECT_ID: project.id, AGENT_PROJECT_DIR: project.workDir };
  delete out.AGENT_PROJECT_DATA_DIR;
  if (project.dataDir) out.AGENT_PROJECT_DATA_DIR = project.dataDir;
  // Явно в обе стороны: лаунчер, поднятый из сессии другого агента, унаследовал бы его static.
  if (access?.enforced === true) out.TELEGRAM_ACCESS_MODE = "static";
  else delete out.TELEGRAM_ACCESS_MODE;
  setApproved(APPROVED_ACCESS, access, out);
  // Вставки плагина: голосовые расшифровывает тот же скрипт, что у роутера и моста Codex;
  // вопрос о разрешении — на языке панели.
  out.AGENT_CONSOLE_VOICE_SCRIPT = join(REPO, "codex-bridge", "transcribe_voice.py"); // для вставки v3 и раньше
  out.AGENT_CONSOLE_VOICE_NODE_SCRIPT = join(REPO, "codex-bridge", "transcribe-voice.mjs");
  // Ролики: лист кадров и путь к файлу — тем же кодом, что у роутера и моста Codex.
  out.AGENT_CONSOLE_MOTION_SCRIPT = join(REPO, "console-core", "motion-note.mjs");
  out.AGENT_CONSOLE_VIDEO_NOTE_SCRIPT = join(REPO, "console-core", "video-note.mjs");
  out.AGENT_CONSOLE_CHAT_LOG_MODULE = join(REPO, "console-core", "chat-log.mjs");
  // Кто писал, кроме владельца: плагин ведёт журнал, таймеры и письма коллегам получают
  // пометку (console-core/foreign-log.mjs).
  out.AGENT_CONSOLE_FOREIGN_LOG_MODULE = join(REPO, "console-core", "foreign-log.mjs");
  // Группы, где бот есть, но не разрешены: плагин отмечает их для карточки доступа.
  out.AGENT_CONSOLE_SEEN_GROUPS_MODULE = join(REPO, "console-core", "seen-groups.mjs");
  // Агент занят долгим делом, а человек ждёт ответа: плагин один раз пишет за него.
  out.AGENT_CONSOLE_BUSY_NOTICE_MODULE = join(REPO, "console-core", "busy-notice.mjs");
  // Команды владельца в меню бота (/restart, /model, /effort): исполняет панель, а не агент.
  out.AGENT_CONSOLE_COMMANDS_MODULE = join(REPO, "console-core", "telegram-commands.mjs");
  // И прежняя переменная: плагин, где осталась вставка restart v1, грузит по ней /restart.
  out.AGENT_CONSOLE_RESTART_MODULE = join(REPO, "console-core", "telegram-restart.mjs");
  out.AGENT_CONSOLE_LANG = readLanguage(env) ?? FALLBACK;
  // Управление компьютером: плагину — файл, где он считает сообщения владельца (новое
  // снимает остановку), и id владельца. Не положено — переменных нет.
  delete out.AGENT_CONSOLE_COMPUTER_SEQ;
  delete out.AGENT_CONSOLE_COMPUTER_OWNER;
  if (computer?.enabled) {
    out.AGENT_CONSOLE_COMPUTER_SEQ = join(stateDir, "computer", "owner-seq");
    out.AGENT_CONSOLE_COMPUTER_OWNER = computer.ownerId;
  }
  return out;
}

/**
 * Управление компьютером в общем режиме — как у лаунчера Windows: сессия одна на всех, поэтому
 * только агенту, которому пишет один владелец (computer-access.mjs). {enabled, ownerId, reason}.
 */
export function sharedComputer({ access, env = process.env, totp = readTotpConfig }) {
  const ownerId = String(totp(env)?.ownerUserId ?? "");
  const result = computerAccess({ snapshot: access?.enforced === true ? access.snapshot : "", ownerId, staticMode: access?.enforced === true });
  return { ...result, ownerId: result.enabled ? ownerId : "" };
}

/**
 * Канал Telegram: плагин пишет свой номер в bot.pid каталога агента. Через channelGraceMs
 * после старта его нет или процесс мёртв — сессия без канала: сообщения не доходят. Тогда
 * причина, как у панели Windows: папка проекта не доверена — claude стоит на вопросе о
 * доверии («ЖДЁТ ДОВЕРИЯ»), иначе «БЕЗ КАНАЛА». null — канал есть. stale — отпечаток bot.pid до
 * запуска консоли (botPidStamp): нетронутый с тех пор файл — от прошлого запуска, и его номер мог
 * достаться чужой программе. Удалять его нельзя: по нему новый плагин находит и гасит осиротевший.
 */
export function channelProblem(stateDir, agentId, { stale, env = process.env, alive = pidAlive, trusted = isAgentWorkDirTrusted } = {}) {
  const botPid = readPid(join(stateDir, "bot.pid"));
  if (botPid && botPidStamp(stateDir) !== stale && alive(botPid)) return null;
  return trusted({ agentId, env }) === false ? "trust-prompt" : "no-channel";
}

/** Отпечаток bot.pid: меняется с каждой записью плагина; null — файла нет. */
export function botPidStamp(stateDir) {
  const file = join(stateDir, "bot.pid");
  try { return `${statSync(file, { bigint: true }).mtimeNs} ${readFileSync(file, "utf8")}`; } catch { return null; }
}

/**
 * Состояние для службы по транскрипту и будильнику. Вход восстановлен — это уже обрыв, его
 * будят; лимит подписки — «ЛИМИТ» до своего срока, потом тоже обрыв (console-core/usage-limit.mjs).
 */
export function sharedState(activity, { loginAt = null, now = Date.now() } = {}) {
  if (activity.stall && activity.stallKind === "limit" && limitActive(activity.limit, now)) return "limit";
  if (activity.stall) return activity.stallKind === "auth" && !loginRenewedAfter(activity.stall, loginAt) ? "need-login" : "api-stall";
  return activity.busy ? "working" : "idle";
}

export const statusFile = (stateDir) => join(stateDir, "shared", "status.json");

const readPid = (file) => { try { const n = Number(readFileSync(file, "utf8").trim()); return Number.isSafeInteger(n) && n > 0 ? n : null; } catch { return null; } };

function writePrivate(file, text) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, text, { mode: 0o600 });
  chmodSync(file, 0o600);
}

/** Поднять агента; завершается, когда консоль закрылась или пришёл сигнал остановки. */
export async function launchClaudeShared(agentId, {
  env = process.env, platform = process.platform, consoles = createConsoles(), wait = waitForStop, trust = ensureProjectTrusted,
  totp = readTotpConfig, patchPlugin = () => patchPluginServer(env.AGENT_CONSOLE_PLUGIN_HOME || env.HOME || env.USERPROFILE || ""), projectsRoot = claudeProjectsRoot(env),
  clearVeto = () => clearChannelAuthVeto(authCachePath(env)), channel = (dir, id, stale) => channelProblem(dir, id, { env, stale }), channelGraceMs = 90_000,
  pollMs = 2000, graceMs = 60_000, exitWaitMs = 15_000, now = Date.now, loginAt = () => claudeLoginAt(env), sleep = (ms) => new Promise((done) => setTimeout(done, ms)), log = console.error, ...guardOptions
} = {}) {
  refuseOnWindows("agents/claude/launch.ps1", platform);
  const launch = prepareClaudeShared(agentId, { env });
  const { stateDir } = launch;
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  securePrivateRoots(env, [stateDir]);
  if (!consoles.available()) throw new Error("нет tmux: агенту Claude в общем режиме нужна консоль — поставьте tmux (apt install tmux, brew install tmux)");
  const token = readBotToken(stateDir);
  const name = sessionName(agentId);
  await withGuardedLaunch({ ...guardOptions, stateDir, token, checks: [{ kind: "claude", id: agentId }], env, log }, async ([access]) => {
    // Замок наш, а консоль с этим именем есть — её оставил упавший лаунчер. Плагин в ней
    // держит бота, и новый не получал бы сообщений.
    if (consoles.alive(name)) { log(`закрываю консоль прошлого запуска ${name}`); consoles.stop(name); }
    const trusted = trust({ agentId, env });
    if (!["already", "trusted"].includes(trusted.state)) log(`Доверие к папке проекта: ${trusted.message}`);
    switchSessionMode(stateDir, false);
    const model = chooseClaudeModel(stateDir, launch.agent.defaultModel);
    const session = resolveClaudeSession(stateDir, { projectsRoot });
    const settingsFile = join(consoleHome(env), "agents", agentId, "settings.json");
    writePrivate(settingsFile, `${JSON.stringify(launch.settings, null, 2)}\n`);
    const computer = sharedComputer({ access, env, totp });
    let mcpFile = null;
    if (computer.enabled) {
      mcpFile = join(dirname(settingsFile), "computer-mcp.json");
      mkdirSync(join(stateDir, "computer"), { recursive: true, mode: 0o700 });
      writePrivate(mcpFile, JSON.stringify({ mcpServers: { computer: { type: "stdio", command: process.execPath, args: [join(REPO, "claude-router", "computer-mcp.mjs")], env: { COMPUTER_STATE_DIR: stateDir, AGENT_CONSOLE_COMPUTER_OWNER: computer.ownerId } } } }, null, 2));
    } else log(`управление компьютером выключено: ${computer.reason}`);
    try { for (const r of patchPlugin()) log(`reply-patch: ${r.state}\t${r.file}`); } catch (error) { log(`reply-patch: ${error.message}`); }
    // Вето в общем кэше CLI не дало бы плагину стартовать ни у кого — снять до запуска.
    const veto = clearVeto();
    if (["cleared", "reset", "failed"].includes(veto.status)) log(`вето авторизации плагина: ${veto.status}${veto.removed.length ? ` (${veto.removed.join(", ")})` : ""}${veto.error ? ` — ${veto.error}` : ""}`);

    const shared = join(stateDir, "shared");
    mkdirSync(shared, { recursive: true, mode: 0o700 });
    const exitFile = join(shared, "exit.json");
    const drainFile = join(shared, STOP_REQUEST_FILE);
    // Ответ службе «сон отложен»: без него служба числила бы работающего агента спящим.
    const deferredFile = join(shared, STOP_DEFERRED_FILE);
    const wakeFile = join(shared, "wake.request");
    const pidFile = join(shared, "console.pid");
    rmSync(drainFile, { force: true }); // старая просьба новый запуск не трогает
    rmSync(deferredFile, { force: true });
    rmSync(wakeFile, { force: true });
    const logFile = join(stateDir, "launch.log");
    const logSize = () => { try { return statSync(logFile).size; } catch { return 0; } };
    const logSince = (from) => { try { return readFileSync(logFile).subarray(from).toString("utf8"); } catch { return ""; } };
    let stopping = false;
    let startedAt = now();
    // Замок отпускается, когда claude действительно вышел: иначе новый запуск застал бы
    // старый плагин на том же боте (409 до тех пор, пока тот не умрёт).
    const exited = async () => {
      for (const until = now() + exitWaitMs; !existsSync(exitFile) && now() < until;) await sleep(250);
    };
    const stopped = wait(async () => { stopping = true; consoles.stop(name); await exited(); });
    const wake = createWakePlan({ maxAttempts: WAKE_MAX });
    let lastWake = null; // для строки уведомлений службы
    const wakeText = () => wakeMessage(env);

    /** Одна консоль с claude: до выхода claude или остановки. Код выхода — из exitFile. */
    async function runConsole(argv) {
      rmSync(exitFile, { force: true });
      rmSync(pidFile, { force: true });
      const staleBot = botPidStamp(stateDir);
      const specFile = join(shared, `spec-${randomBytes(8).toString("hex")}.json`);
      writePrivate(specFile, JSON.stringify({
        cwd: launch.project.workDir, argv, env: sharedEnv(launch, { access, computer, env }), log: logFile, exitFile, launcherPid: process.pid, pidFile,
      }));
      try { consoles.start(name, { cwd: launch.project.workDir, command: [process.execPath, SHIM, specFile] }); } catch (error) {
        rmSync(specFile, { force: true });
        throw new Error(`консоль не открылась: ${error.message}`);
      }
      startedAt = now();
      try {
        while (!stopping && consoles.alive(name)) {
          const transcript = findTranscript(projectsRoot, session.sessionId);
          const activity = transcriptActivity(transcript ? tailLines(transcript) : []);
          let lastActivity = null;
          try { lastActivity = transcript ? statSync(transcript).mtime.toISOString() : null; } catch { /* файл ротируют */ }
          const login = activity.stallKind === "auth" ? loginAt() : null;
          let state = sharedState(activity, { loginAt: login, now: now() });
          const lost = channel(stateDir, agentId, staleBot);
          if (now() - startedAt >= channelGraceMs) state = lost ?? state;
          if (existsSync(drainFile)) {
            rmSync(drainFile, { force: true });
            if (state === "idle") {
              log("сон: простаивает — закрываю консоль");
              stopping = true;
              consoles.stop(name);
              await exited();
              break;
            }
            log(`сон отложен: агент ${state}`);
            writeFileAtomic(deferredFile, new Date(now()).toISOString());
          }
          writeFileAtomic(statusFile(stateDir), JSON.stringify({ pid: process.pid, updatedAt: new Date(now()).toISOString(), state, channel: lost === null, lastActivity, sessionId: session.sessionId, wake: lastWake, consolePid: readPid(pidFile),
            limit: state === "limit" ? { at: activity.limit.at, until: activity.limit.until ?? null } : null }));
          // Первую минуту не будим: экран claude ещё не готов принять текст, а сессия,
          // поднятая на обрыве, может и сама продолжить.
          if (existsSync(wakeFile)) {
            rmSync(wakeFile, { force: true });
            wake.touched(now());
            try { consoles.type(name, wakeText()); log("будильник: по кнопке в панели"); } catch (error) { log(`будильник: не набрал текст: ${error.message}`); }
          } else if (now() - startedAt >= graceMs && wake.decide(activity, now(), { loginAt: login }) === "wake") {
            const attempt = wake.attempted(now());
            lastWake = { attempt, max: WAKE_MAX, at: new Date(now()).toISOString() };
            const why = activity.stallKind === "auth" ? "вход восстановлен" : "сбой API";
            try { consoles.type(name, wakeText()); log(`будильник: ${why}, попытка ${attempt}`); } catch (error) { log(`будильник: не набрал текст: ${error.message}`); }
          }
          await Promise.race([sleep(pollMs), stopped]);
        }
      } finally {
        rmSync(statusFile(stateDir), { force: true });
        rmSync(specFile, { force: true });
        if (!stopping) consoles.stop(name);
      }
      let exit = null;
      try { exit = JSON.parse(readFileSync(exitFile, "utf8")); } catch { /* закрыли снаружи */ }
      log(`консоль ${name} закрыта${exit ? `: claude вышел с кодом ${exit.code ?? exit.signal}` : ""}`);
      return exit;
    }

    const argv = sharedCommand(launch, { session, settingsFile, model, mcpFile, env });
    const logFrom = logSize();
    const exit = await runConsole(argv);
    // Новая версия Claude Code отвергла ступень рассуждения: без флага, чтобы бот не молчал.
    if (!stopping && effortRejected({ argv, code: exit?.code, elapsedMs: now() - startedAt, stderr: logSince(logFrom) })) {
      log(`claude отверг --effort ${launch.agent.effort}: запускаю без ступени рассуждения (Claude Code думает со своим умолчанием)`);
      await runConsole(withoutEffort(argv));
    }
  });
}

await runLauncher(import.meta.url, "id агента", launchClaudeShared, (id) => ({ kind: "agent", id }));
