// Contract smoke test against the bundled Codex app-server. No model turn and
// no network call are made: it only negotiates experimentalApi and creates an
// ephemeral thread carrying the dynamic tool spec.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { bundledCodexPath } from "../codex-bridge/codex-binary.mjs";
import { TELEGRAM_FILE_REPLY_TOOL } from "../codex-bridge/telegram-file-reply.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "..");
const executable = bundledCodexPath();

if (!existsSync(executable)) {
  console.log("SKIP: нет Codex моста (npm ci в codex-bridge)");
  process.exit(0);
}

const child = spawn(executable, ["app-server", "--stdio", "--disable", "shell_snapshot"], {
  cwd: repo,
  stdio: ["pipe", "pipe", "pipe"],
  windowsHide: true,
});
child.stdout.setEncoding("utf8");
child.stderr.setEncoding("utf8");

let nextId = 1;
let buffer = "";
let stderr = "";
const pending = new Map();
child.stderr.on("data", (chunk) => (stderr += chunk));
child.stdout.on("data", (chunk) => {
  buffer += chunk;
  let newline;
  while ((newline = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    if (!line) continue;
    const message = JSON.parse(line);
    const entry = pending.get(message.id);
    if (entry) {
      pending.delete(message.id);
      clearTimeout(entry.timer);
      if (message.error) entry.reject(new Error(message.error.message || JSON.stringify(message.error)));
      else entry.resolve(message.result);
    }
  }
});

function request(method, params) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`timeout ${method}; ${stderr.slice(-500)}`));
    }, 15_000);
    pending.set(id, { resolve, reject, timer });
    child.stdin.write(`${JSON.stringify({ method, id, params })}\n`);
  });
}

try {
  const initialized = await request("initialize", {
    clientInfo: { name: "dynamic_tool_contract_test", title: "Dynamic tool contract test", version: "1.0.0" },
    capabilities: { experimentalApi: true, requestAttestation: false },
  });
  if (!initialized?.userAgent) throw new Error("initialize не вернул userAgent");
  child.stdin.write(`${JSON.stringify({ method: "initialized", params: {} })}\n`);

  const started = await request("thread/start", {
    cwd: repo,
    approvalPolicy: "never",
    sandbox: "danger-full-access",
    developerInstructions: "contract test",
    ephemeral: true,
    dynamicTools: [TELEGRAM_FILE_REPLY_TOOL],
  });
  if (!started?.thread?.id) throw new Error("thread/start не принял dynamicTools");
  console.log("OK: фактический app-server принял experimentalApi и TelegramFileReply на thread/start");
} finally {
  child.stdin.end();
  const exited = new Promise((resolveExit) => child.once("exit", resolveExit));
  const timer = setTimeout(() => child.kill(), 2_000);
  await exited;
  clearTimeout(timer);
}
