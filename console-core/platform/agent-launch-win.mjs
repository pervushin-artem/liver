// Запуск агентов на Windows — перенос panel/supervisor-launch.ps1 (Start-AgentTabs,
// Start-ConsoleHolder, Start-SecretaryHidden). Зовут через agent-launch.mjs.
//
// Командные строки — знак в знак как у PowerShell: по ним каждая из двух служб находит агентов,
// поднятых другой, а уборка узнаёт лаунчер (agent-owner.json). Золотой набор —
// tests/fixtures/agent-launch-lines.json, обе стороны сверяет tests/test-platform-agent-launch.mjs.
//
// Агент не зависит от жизни службы:
// - вкладка — wt.exe отдельным процессом (detached); окном владеет Windows Terminal. Свой Ctrl+C
//   он включает при старте сам, поэтому новая группа процессов вкладкам не мешает;
// - держатель и секретарь — через startApart (start-process.mjs);
// - окно без Windows Terminal — `start` внутри cmd: окно — внук, cmd сразу выходит.
//
// На экране видны только окна режима «В Windows Terminal», который владелец выбрал сам.

import { spawn } from "node:child_process";
import { existsSync, lstatSync } from "node:fs";
import { join, win32 } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { HOLDER_EXIT, HOLDER_STATUS_FILE, REPO, agentArgument, hasConsole, holderDir, holderNotStarted, holderScript, launcherArgs, launcherScript } from "../agent-launchers.mjs";
import { authCachePath, clearChannelAuthVeto } from "../channel-veto.mjs";
import { readJsonOrDefault } from "../fsutil.mjs";
import { readConsolesMode } from "../i18n.mjs";
import { windowsPowerShellEnv } from "../winps.mjs";
import { agentEnv, scrubbedEnv } from "./agent-env.mjs";
import { quoted } from "./command-line.mjs";
import { windowsProgram } from "./exec-search.mjs";
import { pathDirs } from "./paths.mjs";
import { desktopAppEnv, longLivedNode, nodeChildEnv } from "./programs.mjs";
import { startApart } from "./start-process.mjs";

/** Постоянное имя окна: вкладки агентов — в одном окне, а не в последнем активном. */
const WINDOW_NAME = "AgentConsole";
/** Программа вкладки и окна — именем, как у PowerShell: её запускает Windows Terminal или cmd. */
const TAB_PROGRAM = "powershell.exe";
/** Сколько ждать: процесса от промежуточного PowerShell (на холодной машине он стартует долго); ответа держателя с его появления; wt и cmd. */
const START_WAIT_MS = 60_000;
const HOLDER_WAIT_MS = 20_000;
const WINDOW_WAIT_MS = 15_000;
const STEP_MS = 200;
/** Сколько запускать разом на вызов: у каждого свой powershell.exe на секунду. */
const AT_ONCE = 3;

// --- командные строки (чистые функции) -------------------------------------------------

/** Аргумент — как ConvertTo-CommandLineArgument: кавычки, если в нём пробел (\s у .NET), кавычка или «;». */
const argument = (value) => (/[\f\n\r\t\v\x85\p{Z}";]/u.test(value) ? quoted(value) : value);
const line = (args) => args.map((value) => argument(String(value))).join(" ");

/**
 * Аргумент wt.exe: «;» — с «\\». Terminal делит по нему команды и внутри кавычек, уже после разбора
 * строки: заголовок «x;программа» запустил бы программу, а агент не поднялся бы.
 */
const terminalArgument = (value) => argument(value.replaceAll(";", "\\;"));

/**
 * Строку вкладки Terminal пропускает через ExpandEnvironmentStrings: папка «%USERNAME%» стала бы именем
 * пользователя, и экранирования у него нет. Такому агенту — своё окно (там «%» экранирует cmd).
 */
const needsWindow = ({ kind, agent }, root) => launcherArgs(kind, agent, root).some((value) => /%[^%]+%/.test(value));

/** Аргументы wt.exe: вкладка на агента, все одним вызовом; между вкладками — настоящий разделитель. */
export const terminalLine = (agents, root = REPO) => `-w ${WINDOW_NAME} ${agents.map(({ kind, agent, title }) => (
  ["new-tab", "--title", title, "--suppressApplicationTitle", TAB_PROGRAM, ...launcherArgs(kind, agent, root)].map(terminalArgument).join(" ")
)).join(` ${argument(";")} `)}`;

/** Аргументы node для держателя консоли. */
export const holderLine = ({ kind, agent, title }, root = REPO) => line([holderScript(root), "--kind", kind, "--agent", agentArgument(kind, agent), "--title", title]);

/** Аргументы powershell.exe для секретаря. */
export const secretaryLine = ({ agent }, root = REPO) => line(launcherArgs("secretary", agent, root));

/**
 * Аргументы cmd.exe: агент в своём окне. В строке — данные (имя каталога, заголовок), поэтому
 * каждый знак, который cmd толкует сам, — с «^», перевод строки — пробелом (docs/БЕЗОПАСНОСТЬ.md,
 * «Имена каталогов и заголовки — данные»). Заголовок обязателен: без него `start` принял бы за
 * него программу.
 */
export function windowLine({ kind, agent, title }, root = REPO) {
  const start = `start "${title.replaceAll('"', "'")}" ${TAB_PROGRAM} ${line(launcherArgs(kind, agent, root))}`;
  return `/d /v:off /c ${start.replace(/[\r\n]+/g, " ").replace(/[()%!^"<>&|]/g, "^$&")}`;
}

// --- запуск ----------------------------------------------------------------------------

/** wt.exe в PATH — обычно псевдоним приложения: statSync его не открывает, lstatSync видит. */
export function findTerminal(env, exists = (file) => { try { return !lstatSync(file).isDirectory(); } catch { return false; } }) {
  return pathDirs(env, "win32").map((dir) => win32.join(dir, "wt.exe")).find(exists) ?? null;
}

/** Готовая командная строка — как есть, программа — в кавычках, как у .NET. */
const verbatim = (program) => ({ windowsVerbatimArguments: true, argv0: `"${program}"`, stdio: "ignore" });

/** Чем кончился запускающий процесс: { code }, { error } — не запустился; {} — не вышел в срок или запуск отменён. */
function outcome(start, waitMs, signal) {
  return new Promise((resolve) => {
    let child;
    try { child = start(); } catch (error) { resolve({ error }); return; }
    const done = (value) => { clearTimeout(timer); signal?.removeEventListener("abort", cancel); child.unref?.(); resolve(value); };
    const cancel = () => done({});
    const timer = setTimeout(cancel, waitMs);
    child.once("error", (error) => done({ error }));
    child.once("exit", (code) => done({ code }));
    signal?.addEventListener("abort", cancel);
    if (signal?.aborted) cancel();
  });
}

/** Ждать startApart: ready(состояние) — агент запущен. */
async function settle(apart, ready, { startMs, waitMs, stepMs, signal }) {
  let limit = startMs;
  let since = Date.now();
  let born = false;
  try {
    for (;;) {
      const ended = apart.ended; // до проверок: последние строки вывода приходят раньше
      if (apart.problem) return { result: "failed", problem: apart.problem };
      if (apart.pid && ready(apart)) return { result: "started", pid: apart.pid };
      if (apart.exitCode !== null) {
        if (holderNotStarted(apart.exitCode)) return { result: "failed", problem: `exit ${apart.exitCode}` };
        return { result: "started", detail: apart.exitCode === HOLDER_EXIT.running ? "running" : "exited" };
      }
      if (ended) return { result: "unknown", problem: "powershell.exe exited without an answer" };
      if (signal?.aborted) return { result: "unknown", problem: "cancelled while starting" };
      // Срок ответа — с появления процесса: медленный старт PowerShell его не съедает.
      if (apart.pid && !born) { born = true; limit = waitMs; since = Date.now(); }
      if (Date.now() - since >= limit) return { result: "unknown", problem: `${born ? "no answer" : "no process"} in ${Math.round(limit / 1000)} s` };
      await sleep(stepMs);
    }
  } finally { apart.stop(); }
}

/** Очередь с пределом одновременных: slot(run) — ответ run. */
function limiter(limit) {
  const waiting = [];
  let active = 0;
  return async (run) => {
    if (active >= limit) await new Promise((go) => waiting.push(go)); // место передаёт закончивший
    else active++;
    try { return await run(); } finally { if (waiting.length) waiting.shift()(); else active--; }
  };
}

/** launchAgents (agent-launch.mjs) для Windows. Параметры после signal — для проверок. */
export async function launchOnWindows(agents, {
  env = process.env, signal = null, root = REPO, node = longLivedNode({ env }), spawnImpl = spawn, apart = startApart, terminal = findTerminal,
  exists = existsSync, clearVeto = () => clearChannelAuthVeto(authCachePath(env, "win32")), startMs = START_WAIT_MS, waitMs = HOLDER_WAIT_MS, windowWaitMs = WINDOW_WAIT_MS, stepMs = STEP_MS,
} = {}) {
  // Без переменных сессии Claude: с ними агент — «дочерняя сессия», без транскрипта и канала Telegram.
  // PSModulePath от PowerShell 7 вкладке и окну тоже ни к чему (winps.mjs).
  const cleanEnv = windowsPowerShellEnv(desktopAppEnv(scrubbedEnv(agentEnv(env))));
  const slot = limiter(AT_ONCE);
  const cancelled = (via) => ({ result: "cancelled", via });
  const wait = { startMs, waitMs, stepMs, signal };

  async function hidden(agent) {
    if (signal?.aborted) return cancelled("hidden");
    const started = apart(windowsProgram("powershell.exe"), secretaryLine(agent, root), { env: cleanEnv, cwd: root });
    return { via: "hidden", ...await settle(started, () => true, wait) };
  }

  async function held(agent) {
    if (signal?.aborted) return cancelled("liver");
    const script = holderScript(root);
    if (!exists(script)) return { result: "failed", via: "liver", problem: `no ${script}` };
    const file = join(holderDir(agent.kind, agent.agent, env), HOLDER_STATUS_FILE);
    const started = apart(node.program, holderLine(agent, root), { env: nodeChildEnv(cleanEnv, { electron: node.electron }), cwd: root, watch: true });
    // Файл от прежнего, убитого держателя ничего не значит: номер в нём — другого процесса.
    return { via: "liver", ...await settle(started, ({ pid }) => readJsonOrDefault(file)?.pid === pid, wait) };
  }

  async function inWindow(agent) {
    if (signal?.aborted) return cancelled("window");
    const cmd = windowsProgram("cmd.exe");
    // cmd — без окна; своё, видимое, открывает агенту `start`.
    const { code, error } = await outcome(() => spawnImpl(cmd, [windowLine(agent, root)], { ...verbatim(cmd), cwd: root, env: cleanEnv, windowsHide: true }), windowWaitMs, signal);
    if (code === 0) return { result: "started", via: "window" };
    if (error || code !== undefined) return { result: "failed", via: "window", problem: error?.message ?? `cmd.exe: exit ${code}` };
    return { result: "unknown", via: "window", problem: "cmd.exe has not exited" };
  }

  const windows = async (tabs, problem) => (await each(tabs, inWindow)).map((answer) => ({ ...answer, problem: [problem, answer.problem].filter(Boolean).join("; ") }));

  async function inTabs(all) {
    if (signal?.aborted) return all.map(() => cancelled("terminal"));
    const wt = terminal(env);
    if (!wt) return windows(all, "wt.exe not found");
    const [separate, tabs] = [true, false].map((own) => all.filter((agent) => needsWindow(agent, root) === own));
    const opened = new Map();
    const keep = (list, answers) => list.forEach((agent, i) => opened.set(agent, answers[i]));
    keep(separate, await windows(separate, "Windows Terminal would expand %…% in the path"));
    if (tabs.length) keep(tabs, await openTabs(wt, tabs));
    return all.map((agent) => opened.get(agent));
  }

  async function openTabs(wt, tabs) {
    if (signal?.aborted) return tabs.map(() => cancelled("terminal"));
    // windowsHide здесь спрятал бы само окно Terminal: wt.exe передаёт ему вид своего окна.
    const { code, error } = await outcome(() => spawnImpl(wt, [terminalLine(tabs, root)], { ...verbatim(wt), cwd: root, env: cleanEnv, detached: true, windowsHide: false }), windowWaitMs, signal);
    if (code === 0) return tabs.map(() => ({ result: "started", via: "terminal" }));
    // wt ещё жив — вкладки, скорее всего, созданы: запасное окно подняло бы вторую копию агента.
    if (!error && code === undefined) return tabs.map(() => ({ result: "unknown", via: "terminal", problem: "wt.exe has not exited" }));
    return windows(tabs, `wt.exe: ${error?.message ?? `exit ${code}`}`);
  }

  const each = (items, run) => Promise.all(items.map((item) => slot(() => run(item))));
  const answers = new Map();
  const ready = agents.filter((agent) => {
    const script = launcherScript(agent.kind, root);
    if (script && exists(script)) return true;
    answers.set(agent, { result: "failed", via: null, problem: script ? `no ${script}` : `unknown kind ${agent.kind}` });
    return false;
  });
  const consoles = ready.filter((agent) => hasConsole(agent.kind));
  const secretaries = ready.filter((agent) => !hasConsole(agent.kind));
  // Вето канала снимается до запуска: после старта сессии CLI второй попытки не делает.
  const veto = consoles.length && !signal?.aborted ? clearVeto() : null;
  const opened = readConsolesMode(env) === "liver" ? each(consoles, held) : consoles.length ? inTabs(consoles) : [];
  const [shown, background] = await Promise.all([opened, each(secretaries, hidden)]);
  consoles.forEach((agent, i) => answers.set(agent, shown[i]));
  secretaries.forEach((agent, i) => answers.set(agent, background[i]));
  return { agents: agents.map((agent) => answers.get(agent)), veto };
}
