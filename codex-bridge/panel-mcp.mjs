// Инструменты панели для Codex: MCP-сервер, который запускает сам Codex. Он только передаёт
// строки протокола мосту и обратно (panel-tools.mjs): отвечает мост, он один знает ход, чат
// и токен. STDOUT — только протокол.
import { createConnection } from "node:net";

const { AGENT_PANEL_PIPE: pipe, AGENT_PANEL_SECRET: secret } = process.env;
if (!pipe || !secret) {
  console.error("[panel-mcp] нет AGENT_PANEL_PIPE/AGENT_PANEL_SECRET — запускается только мостом агента");
  process.exit(1);
}
const socket = createConnection(pipe);
socket.on("connect", () => {
  socket.write(`${JSON.stringify({ hello: secret })}\n`);
  process.stdin.pipe(socket);
  socket.pipe(process.stdout);
});
socket.on("error", (error) => { console.error(`[panel-mcp] мост недоступен: ${error.code ?? error.message}`); process.exit(1); });
socket.on("close", () => process.exit(0));
