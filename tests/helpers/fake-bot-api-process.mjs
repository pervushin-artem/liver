// Поддельный Bot API отдельным процессом — для наборов PowerShell:
//   node tests/helpers/fake-bot-api-process.mjs <папка>
// Адрес пишет в <папка>/url.txt, вызовы ботов — в <папка>/calls.json ([{ token, method, chat_id, text }]).
// Работает, пока его не остановят, но не дольше десяти минут.
import { renameSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";

const dir = process.argv[2];
const calls = [];
const save = (name, text) => { writeFileSync(join(dir, `${name}.tmp`), text); renameSync(join(dir, `${name}.tmp`), join(dir, name)); };
const server = createServer(async (req, res) => {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  const [, token, method] = /^\/bot([^/]+)\/(\w+)/.exec(req.url) ?? [];
  const body = JSON.parse(raw || "{}");
  calls.push({ token, method, chat_id: String(body.chat_id ?? ""), text: String(body.text ?? "") });
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ ok: true, result: { message_id: calls.length, date: 1, chat: { id: Number(body.chat_id) }, text: body.text } }));
});
let saved = -1;
setInterval(() => {
  if (saved === calls.length) return;
  try { save("calls.json", JSON.stringify(calls)); saved = calls.length; } catch { /* файл читает набор — запишется через миг */ }
}, 50);
setTimeout(() => process.exit(0), 10 * 60_000);
server.listen(0, "127.0.0.1", () => save("url.txt", `http://127.0.0.1:${server.address().port}`));
