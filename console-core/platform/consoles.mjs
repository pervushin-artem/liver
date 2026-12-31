// Консоли агентов Claude в общем режиме: createConsoles() — консоли этой системы, у всех один способ
// набрать строку — input. Windows — consoles-win.mjs; Linux и macOS — здесь: свой сервер tmux
// (`tmux -L liver`), по сессии на агента (docs/ПЕРЕНОС.md). Claude Code в общем режиме — программа с
// экраном (TUI), ей нужен терминал; tmux даёт его без окна, переживает выход из системы
// (служба пользователя) и позволяет набрать текст в консоль — так работает будильник.
//
// Свой сокет `liver`, а не общий: сессии пользователя и агенты не видят друг друга, и
// `kill-server` владельца агентов не трогает. Имя сессии — `agent-<id>`; id агента —
// латиница, цифры и дефис (ids.mjs), так что имя безопасно для tmux.

import { execFileSync } from "node:child_process";

import { AGENT_MARKER } from "../agent-reap.mjs";
import { consoleLine, deadline, failed, inputFiles, refusalOf, typeOnce } from "../console-line.mjs";
import { turnByKey } from "../queues.mjs";
import { createWindowsConsoles } from "./consoles-win.mjs";
import "./exec-search.mjs";
import { runFile } from "./tree-job-tool.mjs";

export const TMUX_SOCKET = "liver";

/**
 * Консоли агентов — держатели console-host (псевдоконсоль ConPTY): Windows. Тот же ответ даёт
 * hostSupported в console-host/runtime.mjs: его грузит обновление прежних версий, и новых имён
 * ядра он не берёт.
 */
export function consoleHostSupported(platform = process.platform) {
  return platform === "win32";
}

/** Консоли агентов и окна входа — сессии своего tmux, без окон: Linux и macOS. */
export function tmuxConsoles(platform = process.platform) {
  return !consoleHostSupported(platform);
}

export const sessionName = (agentId) => `agent-${agentId}`;
/** Консоль агента Codex: журнал его моста (как окно консоли на Windows). */
export const codexSessionName = (agentId) => `codex-${agentId}`;

/** Одинарные кавычки для sh: tmux запускает команду сессии через оболочку. */
export const shellQuote = (value) => `'${String(value).replaceAll("'", "'\\''")}'`;

// Без метки агента (agent-reap.mjs): сервер tmux, поднятый лаунчером одного агента, держит
// консоли всех, и с его меткой уборка этого агента сняла бы чужие консоли.
const tmuxEnv = () => Object.fromEntries(Object.entries(process.env).filter(([name]) => name !== AGENT_MARKER));
const TMUX_MS = 10_000;
/** Срок ввода от постановки в очередь: дольше строка ждать чужих вводов не может. */
const INPUT_MS = 30_000;
const runTmux = (args) => execFileSync("tmux", args, { windowsHide: true, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: TMUX_MS, env: tmuxEnv() });
/** То же без остановки цикла событий. refused — tmux ответил отказом: клавиша точно не ушла. */
async function sendTmux(args) {
  const { status, error, stderr } = await runFile("tmux", args, { timeout: TMUX_MS, env: tmuxEnv() });
  if (status === 0) return;
  throw Object.assign(new Error(error?.message ?? `tmux: exit ${status}: ${String(stderr).trim().slice(0, 300)}`), { refused: status !== null || error?.code === "ENOENT" });
}

/** Последний аргумент команды с «;» на конце tmux считает концом команды и знак съедает. */
const tmuxText = (line) => line.replace(/;$/, "\\;");

/** Консоли этой системы. options — createWindowsConsoles или createTmuxConsoles. */
export function createConsoles({ platform = process.platform, ...options } = {}) {
  return consoleHostSupported(platform) ? createWindowsConsoles(options) : createTmuxConsoles(options);
}

/** run(args), send(args) — вызов tmux: сразу и с ожиданием (в тестах подменяются). Все команды — на сокете liver, с UTF-8. */
function createTmuxConsoles({ run = runTmux, send = sendTmux, pause } = {}) {
  // -f /dev/null: ~/.tmux.conf пользователя не действует. С его remain-on-exit консоль
  // переживала бы claude и лаунчер ждал бы вечно, с destroy-unattached умирала бы сразу.
  const own = (args) => ["-u", "-f", "/dev/null", "-L", TMUX_SOCKET, ...args];
  const tmux = (...args) => run(own(args));
  const inTurn = turnByKey();
  // `=имя` — точное совпадение: без него tmux взял бы и сессию agent-a-2 по префиксу agent-a.
  const target = (name) => `=${name}`;
  return {
    /** Есть ли tmux вообще. */
    available() {
      try { run(["-V"]); return true; } catch { return false; }
    },
    /**
     * Новая сессия без окна; command — массив: программа и аргументы. Папку задаёт `cd` в
     * самой команде, а не `-c`: tmux раскрывает в `-c` форматы, и `#(…)` в имени папки
     * проекта выполнил бы команду оболочки. Команда сессии форматом не раскрывается, а
     * в оболочке путь — в одинарных кавычках.
     */
    start(name, { cwd, command, width = 200, height = 50 }) {
      tmux("new-session", "-d", "-s", name, "-x", String(width), "-y", String(height), `cd -- ${shellQuote(cwd)} && exec ${command.map(shellQuote).join(" ")}`);
    },
    alive(name) {
      try { tmux("has-session", "-t", target(name)); return true; } catch { return false; }
    },
    /** Набрать строку и Enter. -l — буквально: «C-c» в тексте не станет сочетанием клавиш; -- — текст с «-» в начале не флаги. */
    type(name, text) {
      const pane = `${target(name)}:`;
      tmux("send-keys", "-t", pane, "-l", "--", tmuxText(consoleLine(text)));
      tmux("send-keys", "-t", pane, "Enter");
    },
    /**
     * Набрать строку агенту { id } с квитанцией — тот же вызов, что у Windows (consoles-win.mjs):
     * ответ { result: typed | failed | unknown, problem }, исключений нет. Вводы одной консоли — по очереди;
     * ready — простаивает ли ещё агент, спрашивается, когда очередь дошла, перед самой печатью.
     */
    input({ id }, text, { dir, key, notAfter = "", ready = null }) {
      const name = sessionName(id);
      const until = deadline(notAfter, INPUT_MS);
      const keys = (...args) => send(own(["send-keys", "-t", `${target(name)}:`, ...args]));
      return inTurn(name, () => typeOnce({
        refusal: () => "",
        ready: () => refusalOf(ready),
        clear: () => keys("C-u"),
        text: (line) => keys("-l", "--", tmuxText(line)),
        enter: () => keys("Enter"),
      }, { text, receipt: inputFiles(dir, key).receipt, notAfter: until }, { pause })).catch((error) => failed(error.message));
    },
    stop(name) {
      try { tmux("kill-session", "-t", target(name)); } catch { /* уже нет */ }
    },
  };
}
