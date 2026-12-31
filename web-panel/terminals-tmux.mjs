// Консоли агентов в окне Liver на Linux и macOS. Консоли Claude в общем режиме там уже живут
// в tmux (свой сервер `tmux -L liver`, сессия `agent-<id>`; console-core/platform/consoles.mjs),
// держатель не нужен: сервер панели снимает экран открытой вкладки и печатает в неё.
//
// Экран — опросом `capture-pane` раз в 250 мс и только у вкладки, на которую смотрят;
// кадр уходит, только когда изменился. Управляющий режим tmux (-C) дал бы поток без
// опроса, но без обратного давления (pause-after — tmux 3.2+) и с разбором %output;
// для просмотра агента опроса хватает (независимая проверка 04.12.2026).
// Все вызовы tmux — асинхронные: сервер панели не ждёт их.

import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { consoleSize } from "../console-core/holder-protocol.mjs";
import { STREAM_BACKLOG_LIMIT, streamLagging } from "../console-core/bounded.mjs";
import { TMUX_SOCKET } from "../console-core/platform/consoles.mjs";
import { CLAUDE_LOGIN_SESSION } from "../console-core/accounts.mjs";
import { panelTranslator } from "../console-core/i18n.mjs";
import "../console-core/platform/exec-search.mjs"; // не искать программы в текущей папке

const run = promisify(execFile);
export const FRAME_MS = 250;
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

  async function capture(session) {
    const [screen, cursor] = await Promise.all([
      tmux(["capture-pane", "-p", "-e", "-J", "-t", target(session)]),
      tmux(["display-message", "-p", "-t", target(session), "#{cursor_x},#{cursor_y},#{pane_width},#{pane_height}"]),
    ]);
    const [, , cols, rows] = cursor.trim().split(",").map(Number);
    return { data: frame(screen, cursor), cols, rows };
  }

  return {
    supported: true,
    list,

    async stream(id, res) {
      const session = sessionOf(id);
      if (!session || !(await alive(session))) return false;
      if (res.destroyed || res.socket?.destroyed) return true;   // окно ушло, пока проверяли
      res.writeHead(200, { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
      const line = (message) => { if (!res.writableEnded) res.write(`${JSON.stringify(message)}\n`); };
      let last = "", ended = false, busy = false;
      const end = () => { if (ended) return; ended = true; clearInterval(timer); clearInterval(beat); if (!res.writableEnded) res.end(); };
      const tick = async () => {
        if (busy || ended) return;
        busy = true;
        try {
          const shot = await capture(session);
          // Кадр — экран целиком: окну, которое не успевает читать (в очереди потока больше
          // backlogLimit), новые кадры не копятся, а пропускаются — следующий кадр после того,
          // как очередь разойдётся, вернёт ему экран (last не меняется: он уйдёт обязательно).
          if (shot.data !== last && !streamLagging(res, backlogLimit)) { last = shot.data; line({ type: "snapshot", ...shot, title: id.replace(/^claude-/, "") }); }
        } catch {
          if (!(await alive(session))) { line({ type: "exit", code: 0 }); end(); }
        } finally { busy = false; }
      };
      const timer = setInterval(tick, frameMs);
      const beat = setInterval(() => { if (!streamLagging(res, backlogLimit)) line({ type: "ping" }); }, heartbeatMs);
      res.on("close", end);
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
    },

    async resize(id, cols, rows) {
      const session = sessionOf(id);
      if (!session || !(await alive(session))) throw Object.assign(new Error("no terminal"), { code: "ENOTERM" });
      // Не ниже CONSOLE_MIN_ROWS строк — как у держателя (console-core/holder-protocol.mjs).
      const size = consoleSize(cols, rows);
      if (size) await tmux(["resize-window", "-t", `=${session}`, "-x", String(size.cols), "-y", String(size.rows)]);
    },

    close() {},
  };
}
