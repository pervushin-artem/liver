// Инструменты панели для Codex — через MCP, а не через dynamicTools потока.
//
// dynamicTools записываются в поток при создании, и обновить их нельзя: ради нового
// инструмента мост начинал новый разговор, и агент забывал почти всё. Список MCP-сервера
// Codex читает заново при каждом запуске, в том числе в давно идущем потоке (проверено
// исполнением на 0.166, tests/test-codex-live-thread.mjs). Новые указания тогда же
// дописываются в поток (bridge.mjs, applyInstructions). Разговор при обновлениях один.
//
// Codex запускает panel-mcp.mjs, тот передаёт протокол сюда: Windows — именованный канал,
// Linux и macOS — сокет в закрытой папке. Секрет свой у каждого запуска моста.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";

import { nodeChildEnv } from "../console-core/platform/programs.mjs";
import { codexToolsEndpoint } from "../console-core/platform/endpoint.mjs";
import { formatError } from "./bridge-util.mjs";

export const PANEL_SERVER = "panel";
const RELAY = fileURLToPath(new URL("./panel-mcp.mjs", import.meta.url));
// Кружок перекодируется минутами, большой файл долго уходит в Telegram.
const TOOL_TIMEOUT_SEC = 1800;

const same = (a, b) => { const [x, y] = [a, b].map((v) => createHash("sha256").update(String(v)).digest()); return timingSafeEqual(x, y); };

/**
 * tools — описания { name, description, inputSchema }; instructions — общее о них для модели; call(name, args, { threadId, profile }) →
 * { success, text, image? } (image — { data: base64, mimeType }).
 * profiles — «сессия на чат» (docs/CODEX.md): { профиль: [имена инструментов] }. У каждого профиля свой
 * секрет и своя настройка сервера: поток чата получает настройку своего профиля при thread/start, и
 * инструменты вне профиля его потоку не видны и не отвечают. Без profiles — один профиль full.
 * → { config — настройки сервера профиля full для thread/start, resume и fork, configFor(профиль), close }.
 */
export async function startPanelTools({ stateDir, tools, profiles = null, call, instructions = "", log = console }) {
  const names = profiles ?? { full: tools.map((tool) => tool.name) };
  const secrets = Object.fromEntries(Object.keys(names).map((profile) => [profile, randomBytes(32).toString("hex")]));
  const path = codexToolsEndpoint(stateDir);
  const sockets = new Set();

  const answer = async (message, profile) => {
    const { method, params = {} } = message;
    const own = tools.filter((tool) => names[profile].includes(tool.name));
    if (method === "initialize") return { protocolVersion: params.protocolVersion || "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: PANEL_SERVER, version: "1" }, ...(instructions && profile === "full" ? { instructions } : {}) };
    if (method === "ping") return {};
    if (method === "tools/list") return { tools: own.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) };
    if (method !== "tools/call") return null;
    let reply;
    if (!own.some((tool) => tool.name === params.name)) reply = { success: false, text: `неизвестный инструмент ${params.name}` };
    else {
      try { reply = await call(params.name, params.arguments ?? {}, { threadId: params._meta?.threadId, profile }); }
      catch (error) { reply = { success: false, text: formatError(error) }; }
    }
    return {
      content: [...(reply.image ? [{ type: "image", ...reply.image }] : []), { type: "text", text: reply.text }],
      ...(reply.success ? {} : { isError: true }),
    };
  };

  const server = createServer((socket) => {
    sockets.add(socket);
    let profile = null;
    const send = (message) => { if (socket.writable) socket.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`); };
    socket.on("error", () => {});
    socket.on("close", () => sockets.delete(socket));
    createInterface({ input: socket }).on("line", (line) => {
      let message;
      try { message = JSON.parse(line); } catch { return; }
      if (!profile) {
        profile = Object.keys(secrets).find((name) => same(message?.hello ?? "", secrets[name])) ?? null;
        if (!profile) socket.destroy();
        return;
      }
      if (message.id === undefined || !message.method) return;
      void answer(message, profile).then((result) => send(result ? { id: message.id, result } : { id: message.id, error: { code: -32601, message: `нет метода ${message.method}` } }));
    }).on("error", () => {});
  });
  await new Promise((done, fail) => { server.once("error", fail); server.listen(path, done); });
  server.on("error", (error) => log.error(`[инструменты] ${error.message}`));

  // Ключ с точкой — правка одного сервера: остальные MCP-серверы человека остаются.
  const configFor = (profile) => {
    if (!secrets[profile]) throw new Error(`нет профиля инструментов ${profile}`);
    return {
      [`mcp_servers.${PANEL_SERVER}`]: {
        // nodeChildEnv: в программе Liver Node — это Electron, и без признака он открыл бы окно.
        command: process.execPath, args: [RELAY], env: { ...nodeChildEnv({}), AGENT_PANEL_PIPE: path, AGENT_PANEL_SECRET: secrets[profile] },
        // Решает мост: у каждого инструмента свои проверки, а спросить в Telegram некого.
        default_tools_approval_mode: "approve", startup_timeout_sec: 30, tool_timeout_sec: TOOL_TIMEOUT_SEC,
      },
    };
  };

  return {
    config: configFor("full"),
    configFor,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise((done) => server.close(done));
    },
  };
}
