// Консоли агентов Claude в общем режиме на Linux и macOS: свой сервер tmux (`tmux -L liver`),
// по сессии на агента (docs/ПЕРЕНОС.md). Claude Code в общем режиме — программа с
// экраном (TUI), ей нужен терминал; tmux даёт его без окна, переживает выход из системы
// (служба пользователя) и позволяет набрать текст в консоль — так работает будильник.
//
// Свой сокет `liver`, а не общий: сессии пользователя и агенты не видят друг друга, и
// `kill-server` владельца агентов не трогает. Имя сессии — `agent-<id>`; id агента —
// латиница, цифры и дефис (ids.mjs), так что имя безопасно для tmux.

import { execFileSync } from "node:child_process";

import { AGENT_MARKER } from "../agent-reap.mjs";
import "./exec-search.mjs";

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

/**
 * Строка, которую безопасно набрать в консоль Claude Code. Текст бывает чужим (задание
 * таймера пишет сам агент, а его могла подучить пересланная страница), а консоль — это
 * клавиатура: одиночный \r — Enter, ESC и Ctrl-сочетания — команды экрана, строка с «!» —
 * команда оболочки мимо разрешений, «/» — команда Claude Code, «#» — запись в память.
 * Поэтому: все управляющие знаки (C0, C1, DEL, разделители строк Unicode) — пробел, одна
 * строка, и чужой текст никогда не начинает строку. Тот же разбор — в panel/wake-agent.ps1.
 */
export function consoleLine(text) {
  const line = String(text ?? "").replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim();
  return /^[!/#&@\\]/.test(line) ? `Панель: ${line}` : line;
}

/** Одинарные кавычки для sh: tmux запускает команду сессии через оболочку. */
export const shellQuote = (value) => `'${String(value).replaceAll("'", "'\\''")}'`;

// Без метки агента (agent-reap.mjs): сервер tmux, поднятый лаунчером одного агента, держит
// консоли всех, и с его меткой уборка этого агента сняла бы чужие консоли.
const tmuxEnv = () => Object.fromEntries(Object.entries(process.env).filter(([name]) => name !== AGENT_MARKER));
const runTmux = (args) => execFileSync("tmux", args, { windowsHide: true, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 10_000, env: tmuxEnv() });

/** run(args) — вызов tmux (в тестах подменяется). Все команды — на сокете liver, с UTF-8. */
export function createConsoles({ run = runTmux } = {}) {
  // -f /dev/null: ~/.tmux.conf пользователя не действует. С его remain-on-exit консоль
  // переживала бы claude и лаунчер ждал бы вечно, с destroy-unattached умирала бы сразу.
  const tmux = (...args) => run(["-u", "-f", "/dev/null", "-L", TMUX_SOCKET, ...args]);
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
    /** Набрать строку и Enter. -l — буквально: «C-c» в тексте не станет сочетанием клавиш. */
    type(name, text) {
      const pane = `${target(name)}:`;
      tmux("send-keys", "-t", pane, "-l", consoleLine(text));
      tmux("send-keys", "-t", pane, "Enter");
    },
    stop(name) {
      try { tmux("kill-session", "-t", target(name)); } catch { /* уже нет */ }
    },
  };
}
