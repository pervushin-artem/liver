// Консоли агентов в окне Liver на Linux и macOS. Консоли Claude в общем режиме там уже живут
// в tmux (свой сервер `tmux -L liver`, сессия `agent-<id>`; console-core/platform/consoles.mjs),
// держатель не нужен: сервер панели снимает экран открытой вкладки и печатает в неё.
//
// Экран — опросом `capture-pane` и только у вкладки, на которую смотрят; кадр уходит, только
// когда изменился. Снимок — один запуск tmux: раз в FRAME_MS, пока экран меняется, и раз в
// IDLE_FRAME_MS, когда он QUIET_FRAMES снимков подряд прежний; ввод и новый размер возвращают
// частый темп сразу. Открытых потоков — не больше MAX_STREAMS, как у держателей. Управляющий
// режим tmux (-C) дал бы поток без опроса, но без обратного давления (pause-after — tmux 3.2+) и
// с разбором %output; для просмотра агента опроса хватает (независимая проверка 04.12.2026).
// Предел опроса: программа, которая напечатала и тут же вышла, уносит консоль вместе с последним
// выводом — его окно не увидит, если он появился после последнего снимка (до FRAME_MS, в покое до
// IDLE_FRAME_MS). Событий tmux на это не хватает: к ним экрана уже нет, а remain-on-exit держал бы
// консоль вышедшей программы, и лаунчер ждал бы её вечно (console-core/platform/consoles.mjs).
// Все вызовы tmux — асинхронные: сервер панели не ждёт их.

import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { consoleSize } from "../console-core/holder-protocol.mjs";
import { STREAM_BACKLOG_LIMIT, streamLagging } from "../console-core/bounded.mjs";
import { TMUX_SOCKET } from "../console-core/platform/consoles.mjs";
import { CLAUDE_LOGIN_SESSION } from "../console-core/accounts.mjs";
import { panelTranslator } from "../console-core/i18n.mjs";
import { MAX_STREAMS } from "./terminals.mjs";
import "../console-core/platform/exec-search.mjs"; // не искать программы в текущей папке

const run = promisify(execFile);
export const FRAME_MS = 250;
export const IDLE_FRAME_MS = 1000;
export const QUIET_FRAMES = 8;
export const SEND_BATCH = 1000;   // байт на одну команду send-keys
const SESSION = /^agent-([a-z0-9][a-z0-9-]{0,63})$/;
const CODEX_SESSION = /^codex-([a-z0-9][a-z0-9-]{0,63})$/;

const defaultTmux = async (args) => (await run("tmux", ["-u", "-f", "/dev/null", "-L", TMUX_SOCKET, ...args], { windowsHide: true, encoding: "utf8", timeout: 5000, maxBuffer: 8 * 1024 * 1024 })).stdout;

/** id вкладки ↔ сессия tmux: claude-<id> ↔ agent-<id>, codex-<id> ↔ codex-<id> (журнал моста); вход в Claude — login-claude. */
const sessionOf = (id) => (String(id) === CLAUDE_LOGIN_SESSION ? CLAUDE_LOGIN_SESSION
  : /^claude-[a-z0-9][a-z0-9-]{0,63}$/.test(String(id)) ? `agent-${String(id).slice("claude-".length)}`
    : /^codex-[a-z0-9][a-z0-9-]{0,63}$/.test(String(id)) ? String(id) : null);
const target = (session) => `=${session}:`;

/** Кадр для xterm.js: строки экрана с переводом строки терминала и курсор на место. */
export function frame(screen, cursor) {
  const lines = String(screen).replace(/\n$/, "").split("\n");
  const [x, y] = String(cursor).trim().split(",").map(Number);
  return `\x1b[H\x1b[2J${lines.join("\r\n")}\x1b[${(y || 0) + 1};${(x || 0) + 1}H`;
}

/** Байты ввода — для `send-keys -H` (tmux 3.0+): любые клавиши, кириллица, вставка. */
export const hexKeys = (data) => [...Buffer.from(String(data), "utf8")].map((b) => b.toString(16).padStart(2, "0"));

export function createTmuxTerminals({ tmux = defaultTmux, frameMs = FRAME_MS, heartbeatMs = 15_000, env = process.env, backlogLimit = STREAM_BACKLOG_LIMIT } = {}) {
  let streams = 0;
  const watching = new Map();   // сессия → Set(вернуть потоку частый темп)
  const wake = (session) => { for (const faster of watching.get(session) ?? []) faster(); };

  async function list() {
    let out = "";
    try { out = await tmux(["list-sessions", "-F", "#{session_name}"]); } catch { return []; }   // нет сервера — нет консолей
    const names = out.split("\n").map((name) => name.trim());
    const agents = [
      ...names.map((name) => SESSION.exec(name)).filter(Boolean).map((m) => ({ id: `claude-${m[1]}`, kind: "claude", agentId: m[1], title: m[1] })),
      ...names.map((name) => CODEX_SESSION.exec(name)).filter(Boolean).map((m) => ({ id: `codex-${m[1]}`, kind: "codex", agentId: m[1], title: m[1] })),
    ].sort((a, b) => a.id.localeCompare(b.id));
    // Вход в Claude («Подключить» в шапке) — первой вкладкой: его ждёт человек.
    const login = names.includes(CLAUDE_LOGIN_SESSION)
      ? [{ id: CLAUDE_LOGIN_SESSION, kind: "login", agentId: "", title: panelTranslator(env)("registry.accounts.claude_tab") }] : [];
    return [...login, ...agents];
  }

  const alive = async (session) => { try { await tmux(["has-session", "-t", `=${session}`]); return true; } catch { return false; } };

  // Две команды одним запуском (`;`): первая строка — курсор и размер, дальше — экран.
  async function capture(session) {
    const out = await tmux([
      "display-message", "-p", "-t", target(session), "#{cursor_x},#{cursor_y},#{pane_width},#{pane_height}", ";",
      "capture-pane", "-p", "-e", "-J", "-t", target(session),
    ]);
    const cut = out.indexOf("\n");
    const cursor = out.slice(0, cut);
    const [, , cols, rows] = cursor.split(",").map(Number);
    return { data: frame(out.slice(cut + 1), cursor), cols, rows };
  }

  return {
    supported: true,
    list,

    async stream(id, res) {
      const session = sessionOf(id);
      if (!session) return false;
      if (streams >= MAX_STREAMS) throw Object.assign(new Error("too many streams"), { code: "EBUSYTERM" });
      // Место занимается до проверки сессии: иначе одновременные запросы обошли бы предел.
      streams++;
      if (!(await alive(session))) { streams--; return false; }
      if (res.destroyed || res.socket?.destroyed) { streams--; return true; }   // окно ушло, пока проверяли
      res.writeHead(200, { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
      const line = (message) => { if (!res.writableEnded) res.write(`${JSON.stringify(message)}\n`); };
      let last = "", ended = false, quiet = 0, timer = null, released = false;
      const beat = setInterval(() => { if (!streamLagging(res, backlogLimit)) line({ type: "ping" }); }, heartbeatMs);
      const end = () => {
        if (ended) return;
        ended = true;
        clearTimeout(timer);
        clearInterval(beat);
        const others = watching.get(session);
        others.delete(faster);
        if (!others.size) watching.delete(session);
        if (!res.writableEnded) res.end();
      };
      const next = () => { timer = setTimeout(tick, quiet < QUIET_FRAMES ? frameMs : IDLE_FRAME_MS); };
      // Снимок за снимком: следующий назначается, когда кончился прежний, — они не наслаиваются.
      const tick = async () => {
        timer = null;
        try {
          // Кадр — экран целиком: окну, которое не успевает читать (в очереди потока больше
          // backlogLimit), кадры не копятся и не снимаются — первый после того, как очередь
          // разойдётся, вернёт ему экран.
          if (!streamLagging(res, backlogLimit)) {
            const shot = await capture(session);
            quiet = shot.data === last ? quiet + 1 : 0;
            if (shot.data !== last) { last = shot.data; line({ type: "snapshot", ...shot, title: id.replace(/^claude-/, "") }); }
          }
        } catch {
          if (!(await alive(session))) { line({ type: "exit", code: 0 }); end(); }
        }
        if (!ended) next();
      };
      // Ждущий редкого снимка — снимается скоро; частый темп не сдвигается: иначе быстрый набор
      // откладывал бы кадр без конца. Снимок уже идёт (timer пуст) — темп сменит он сам.
      const faster = () => {
        const idle = quiet >= QUIET_FRAMES;
        quiet = 0;
        if (idle && timer) { clearTimeout(timer); next(); }
      };
      if (!watching.has(session)) watching.set(session, new Set());
      watching.get(session).add(faster);
      // Место в пределе освобождает закрытие соединения, а не конец потока (terminals.mjs).
      res.on("close", () => { if (!released) { released = true; streams--; } end(); });
      line({ type: "info", title: id.replace(/^claude-/, "") });
      await tick();
      return true;
    },

    async input(id, data) {
      const session = sessionOf(id);
      const text = String(data ?? "");
      if (!text) return;
      if (text.length > 16 * 1024) throw Object.assign(new Error("input too long"), { code: "ETOOLONG" });
      if (!session || !(await alive(session))) throw Object.assign(new Error("no terminal"), { code: "ENOTERM" });
      // Команда клиента tmux не длиннее 16 КБ: длинную вставку — кусками, по порядку.
      const keys = hexKeys(text);
      for (let i = 0; i < keys.length; i += SEND_BATCH) await tmux(["send-keys", "-t", target(session), "-H", ...keys.slice(i, i + SEND_BATCH)]);
      wake(session);
    },

    async resize(id, cols, rows) {
      const session = sessionOf(id);
      if (!session || !(await alive(session))) throw Object.assign(new Error("no terminal"), { code: "ENOTERM" });
      // Не ниже CONSOLE_MIN_ROWS строк — как у держателя (console-core/holder-protocol.mjs).
      const size = consoleSize(cols, rows);
      if (size) await tmux(["resize-window", "-t", `=${session}`, "-x", String(size.cols), "-y", String(size.rows)]);
      wake(session);
    },

    close() {},
  };
}
