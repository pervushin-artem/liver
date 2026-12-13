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
import { rmSync } from "node:fs";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";

export const PANEL_SERVER = "panel";
const RELAY = fileURLToPath(new URL("./panel-mcp.mjs", import.meta.url));
// Кружок перекодируется минутами, большой файл долго уходит в Telegram.
const TOOL_TIMEOUT_SEC = 1800;

const same = (a, b) => { const [x, y] = [a, b].map((v) => createHash("sha256").update(String(v)).digest()); return timingSafeEqual(x, y); };

async function listenPath(stateDir) {
  if (process.platform === "win32") return `\\\\.\\pipe\\agent-console-codex-tools-${randomBytes(16).toString("hex")}`;
  const { defaultRunDir } = await import("./posix-lease.mjs");
  const { securePrivateDir } = await import("../console-core/private-dirs.mjs");
  const dir = defaultRunDir();
  securePrivateDir(dir);
  // Имя постоянное: брошенный сокет прежнего запуска убирается здесь же. Мост у папки один (lease).
  const path = join(dir, `tools-${createHash("sha256").update(resolve(stateDir)).digest("hex").slice(0, 16)}.sock`);
  rmSync(path, { force: true });
  return path;
}

/**
 * tools — описания { name, description, inputSchema }; call(name, args, { threadId }) →
 * { success, text, image? } (image — { data: base64, mimeType }).
 * → { config — настройки сервера для thread/start, resume и fork, close }.
 */
export async function startPanelTools({ stateDir, tools, call, log = console }) {
  const secret = randomBytes(32).toString("hex");
  const path = await listenPath(stateDir);
  const sockets = new Set();

  const answer = async (message) => {
    const { method, params = {} } = message;
    if (method === "initialize") return { protocolVersion: params.protocolVersion || "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: PANEL_SERVER, version: "1" } };
    if (method === "ping") return {};
    if (method === "tools/list") return { tools: tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) };
    if (method !== "tools/call") return null;
    let reply;
    if (!tools.some((tool) => tool.name === params.name)) reply = { success: false, text: `неизвестный инструмент ${params.name}` };
    else {
      try { reply = await call(params.name, params.arguments ?? {}, { threadId: params._meta?.threadId }); }
      catch (error) { reply = { success: false, text: error instanceof Error ? error.message : String(error) }; }
    }
    return {
      content: [...(reply.image ? [{ type: "image", ...reply.image }] : []), { type: "text", text: reply.text }],
      ...(reply.success ? {} : { isError: true }),
    };
  };

  const server = createServer((socket) => {
    sockets.add(socket);
    let trusted = false;
    const send = (message) => { if (socket.writable) socket.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`); };
    socket.on("error", () => {});
    socket.on("close", () => sockets.delete(socket));
    createInterface({ input: socket }).on("line", (line) => {
      let message;
      try { message = JSON.parse(line); } catch { return; }
      if (!trusted) {
        trusted = same(message?.hello ?? "", secret);
        if (!trusted) socket.destroy();
        return;
      }
      if (message.id === undefined || !message.method) return;
      void answer(message).then((result) => send(result ? { id: message.id, result } : { id: message.id, error: { code: -32601, message: `нет метода ${message.method}` } }));
    }).on("error", () => {});
  });
  await new Promise((done, fail) => { server.once("error", fail); server.listen(path, done); });
  server.on("error", (error) => log.error(`[инструменты] ${error.message}`));

  return {
    // Ключ с точкой — правка одного сервера: остальные MCP-серверы человека остаются.
    config: {
      [`mcp_servers.${PANEL_SERVER}`]: {
        command: process.execPath, args: [RELAY], env: { AGENT_PANEL_PIPE: path, AGENT_PANEL_SECRET: secret },
        // Решает мост: у каждого инструмента свои проверки, а спросить в Telegram некого.
        default_tools_approval_mode: "approve", startup_timeout_sec: 30, tool_timeout_sec: TOOL_TIMEOUT_SEC,
      },
    },
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise((done) => server.close(done));
    },
  };
}
