// Заглушка claude -p для тестов роутера чатов: говорит stream-json и честно поднимает
// MCP-сервер из --mcp-config, как настоящий Claude Code. Модели нет: что делать, задаёт
// само сообщение строками «DO {json}»:
//   {"call":"reply","args":{...}}       вызвать инструмент чата
//   {"perm":"Write","input":{...}}      спросить разрешение (--permission-prompt-tool)
//   {"recall":true}                     ответить reply всем прошлым текстом ЭТОЙ сессии
//   {"sleep":ms}                        подумать подольше (ход идёт)
//   {"waitFile":"путь"}                 думать, пока тест не создаст файл
//   {"limit":"текст"}                   ход кончается отказом лимита подписки (is_error)
// Поведение, проверенное на настоящем claude в S0, повторено: init на каждом ходу,
// режим из settings.permissions.defaultMode (неверный блок — режим по умолчанию),
// запрещённые deny-инструменты исчезают из списка, --resume неизвестной сессии — отказ.

import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const argv = process.argv.slice(2);
const arg = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
const HOME = process.env.FAKE_CLAUDE_HOME;
const LOG = process.env.FAKE_CLAUDE_LOG;
mkdirSync(join(HOME, "sessions"), { recursive: true });

const resume = arg("--resume");
const sid = resume ?? arg("--session-id");
const transcript = join(HOME, "sessions", `${sid}.jsonl`);
if (resume && !existsSync(transcript)) { process.stderr.write(`No conversation found with session ID: ${sid}\n`); process.exit(1); }

// Шкала --effort этой «версии CLI» (FAKE_CLAUDE_EFFORTS): чужая ступень — отказ, как у commander.
const effort = arg("--effort");
if (effort !== undefined && process.env.FAKE_CLAUDE_EFFORTS && !process.env.FAKE_CLAUDE_EFFORTS.split(",").includes(effort)) {
  process.stderr.write(`error: option '--effort <level>' argument '${effort}' is invalid. Allowed choices are ${process.env.FAKE_CLAUDE_EFFORTS.split(",").join(", ")}.\n`);
  process.exit(1);
}

// Настоящий claude 2.1.332 без файла инструкции не запускается.
const promptFile = arg("--append-system-prompt-file");
if (!promptFile || !existsSync(promptFile)) { process.stderr.write(`Error: Append system prompt file not found: ${promptFile}\n`); process.exit(1); }
const prompt = readFileSync(promptFile, "utf8");

let settings = {};
try { settings = JSON.parse(readFileSync(arg("--settings"), "utf8")); } catch { settings = {}; }
const modes = ["acceptEdits", "auto", "bypassPermissions", "default", "dontAsk", "plan"];
const mode = modes.includes(settings?.permissions?.defaultMode) ? settings.permissions.defaultMode : "default";
const denied = new Set((mode === "default" && !modes.includes(settings?.permissions?.defaultMode) ? [] : settings?.permissions?.deny ?? []).filter((r) => !r.includes("(")));
const restricted = argv.includes("--restricted");
let builtin = ["Task", "Bash", "PowerShell", "Monitor", "Read", "Write", "Edit", "Glob", "Grep", "SendMessage", "ListAgents", "CronCreate", "CronDelete", "CronList", "ScheduleWakeup", "RemoteTrigger", "PushNotification", "Workflow", "EnterWorktree", "ExitWorktree", "DesignSync", "WebSearch"];
if (restricted) builtin = builtin.filter((t) => !["Bash", "PowerShell", "Monitor", "Workflow", "RemoteTrigger", "CronCreate"].includes(t));
builtin = builtin.filter((t) => !denied.has(t));
const permTool = arg("--permission-prompt-tool");

// --- MCP-клиент ------------------------------------------------------------------
const mcpConfig = JSON.parse(readFileSync(arg("--mcp-config"), "utf8"));
const servers = Object.entries(mcpConfig.mcpServers);
if (process.env.FAKE_CLAUDE_EXTRA_MCP) servers.push(["plugin:telegram:telegram", null]);
const [name, def] = servers[0];
const mcp = spawn(def.command, def.args, { env: { ...process.env, ...def.env }, stdio: ["pipe", "pipe", "inherit"], windowsHide: true });
let rpcId = 1;
const pendingRpc = new Map();
createInterface({ input: mcp.stdout }).on("line", (l) => { try { const m = JSON.parse(l); pendingRpc.get(m.id)?.(m); pendingRpc.delete(m.id); } catch { /* ignore */ } });
const rpc = (method, params) => new Promise((r) => { const id = rpcId++; pendingRpc.set(id, r); mcp.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`); });
await rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "fake-claude" } });
const listed = (await rpc("tools/list", {})).result.tools.map((t) => `mcp__${name}__${t.name}`);
const tools = [...builtin, ...listed.filter((t) => t !== permTool)];

const out = (e) => process.stdout.write(`${JSON.stringify(e)}\n`);
const log = (e) => LOG && appendFileSync(LOG, `${JSON.stringify({ sid, pid: process.pid, ...e })}\n`);
log({ ev: "start", args: argv, prompt, mode, restricted, env: { TELEGRAM_STATE_DIR: process.env.TELEGRAM_STATE_DIR ?? null, TELEGRAM_BOT_TOKEN: process.env.TELEGRAM_BOT_TOKEN ?? null, CHAT_SESSION_SECRET: process.env.CHAT_SESSION_SECRET ?? null, AGENT_CONSOLE_CHAT_KEY: process.env.AGENT_CONSOLE_CHAT_KEY ?? null, AGENT_CONSOLE_CHAT_OWNER: process.env.AGENT_CONSOLE_CHAT_OWNER ?? null } });

async function callTool(tool, args) {
  const r = await rpc("tools/call", { name: tool, arguments: args });
  const content = r.result?.content ?? [];
  const images = content.filter((c) => c.type === "image").length;
  return { text: content.find((c) => c.type === "text")?.text ?? "", isError: r.result?.isError === true, ...(images ? { images } : {}) };
}

let queue = Promise.resolve();
createInterface({ input: process.stdin }).on("line", (line) => {
  queue = queue.then(async () => {
    let msg; try { msg = JSON.parse(line); } catch { return; }
    const blocks = Array.isArray(msg.message?.content) ? msg.message.content : [{ type: "text", text: String(msg.message?.content ?? "") }];
    const text = blocks.filter((b) => b.type === "text").map((b) => b.text).join("\n");
    out({ type: "system", subtype: "init", session_id: sid, tools, mcp_servers: servers.map(([n]) => ({ name: n, status: "connected" })), permissionMode: mode, model: arg("--model") });
    const prior = existsSync(transcript) ? readFileSync(transcript, "utf8") : "";
    appendFileSync(transcript, `${JSON.stringify({ text })}\n`);
    const results = [];
    for (const m of text.matchAll(/^DO (\{.*\})$/gm)) {
      const act = JSON.parse(m[1]);
      if (act.sleep) await new Promise((r) => setTimeout(r, act.sleep));
      while (act.waitFile && !existsSync(act.waitFile)) await new Promise((r) => setTimeout(r, 50));
      if (act.call) results.push({ call: act.call, ...(await callTool(act.call, act.args ?? {})) });
      if (act.perm) results.push({ perm: act.perm, ...(await callTool(permTool.replace(`mcp__${name}__`, ""), { tool_name: act.perm, input: act.input ?? {}, tool_use_id: "toolu_x" })) });
      if (act.recall) results.push({ call: "reply", ...(await callTool("reply", { text: `RECALL:${prior.replace(/\n/g, " ")}` })) });
    }
    log({ ev: "turn", text, images: blocks.filter((b) => b.type === "image").length, results });
    const limit = [...text.matchAll(/^DO (\{.*\})$/gm)].map((m) => JSON.parse(m[1]).limit).find(Boolean);
    if (limit) { out({ type: "result", subtype: "success", is_error: true, session_id: sid, result: limit }); return; }
    out({ type: "assistant", message: { content: [{ type: "text", text: "готово" }] } });
    out({ type: "result", subtype: "success", is_error: false, session_id: sid, result: "готово" });
  });
});
process.stdin.on("end", async () => { await queue; mcp.stdin.end(); process.exit(0); });
