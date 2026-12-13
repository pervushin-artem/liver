// Агент Codex пишет коллегам по проекту инструментом моста AgentMessage
// (codex-bridge/agent-message-tool.mjs): мост исполняет вызов вне песочницы от имени своего
// агента. Инструмент есть только у агента реестра и входит в отпечаток потока.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { AGENT_MESSAGE_TOOL, executeAgentMessage } from "../codex-bridge/agent-message-tool.mjs";
import { formatPrompt, readInbox } from "../console-core/timers.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

function sandbox() {
  const dir = mkdtempSync(join(tmpdir(), "ac-cxmail-"));
  const env = { ...process.env, AGENT_CONSOLE_HOME: join(dir, "home"), LIVER_DATA_DIR: join(dir, "data"), USERPROFILE: dir };
  mkdirSync(env.AGENT_CONSOLE_HOME, { recursive: true });
  writeFileSync(join(env.AGENT_CONSOLE_HOME, "config.json"), JSON.stringify({
    version: 1,
    projects: [{ id: "shop", name: "Интернет-магазин", workDir: join(dir, "w") }],
    agents: [
      { id: "artist", engine: "codex", project: "shop", purpose: "Художник" },
      { id: "producer", engine: "claude", project: "shop", purpose: "Продюсер", role: "план витрины" },
    ],
  }));
  return { env, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test("AgentMessage: list — коллеги проекта, send — сообщение в очередь получателя с ответом командой Claude", async () => {
  const { env, done } = sandbox();
  try {
    const list = await executeAgentMessage({ action: "list" }, { env, agentId: "artist" });
    assert.equal(list.success, true);
    assert.match(list.text, /producer — «Продюсер», план витрины/);
    const sent = await executeAgentMessage({ action: "send", to: "producer", text: "Картинки товаров 1–10 готовы" }, { env, agentId: "artist" });
    assert.equal(sent.success, true, sent.text);
    const prompt = formatPrompt(readInbox("producer", env));
    assert.match(prompt, /Пишет «Художник» \(artist\)[^]*Картинки товаров 1–10 готовы[^]*send --to artist/);
  } finally { done(); }
});

test("AgentMessage: отказ — текстом модели, без исключения; без id агента не работает", async () => {
  const { env, done } = sandbox();
  try {
    const bad = await executeAgentMessage({ action: "send", to: "nobody", text: "x" }, { env, agentId: "artist" });
    assert.deepEqual([bad.success, /нет агента/.test(bad.text)], [false, true]);
    assert.equal((await executeAgentMessage({ action: "send", to: "producer", text: "x" }, { env, agentId: "" })).success, false);
    assert.equal((await executeAgentMessage({ action: "drop" }, { env, agentId: "artist" })).success, false);
  } finally { done(); }
});

test("мост: AgentMessage — только у агента реестра, входит в отпечаток потока и в thread/start", () => {
  const bridge = readFileSync(join(root, "codex-bridge", "bridge.mjs"), "utf8");
  assert.match(bridge, /process\.env\.AGENT_CONSOLE_AGENT_ID\?\.trim\(\) \? \[AGENT_MESSAGE_TOOL\] : \[\]/);
  assert.match(bridge, /\.update\(JSON\.stringify\(dynamicTools\)\)/);
  assert.match(bridge, /^\s+dynamicTools,$/m);
  assert.equal(AGENT_MESSAGE_TOOL.name, "AgentMessage");
  assert.deepEqual(AGENT_MESSAGE_TOOL.inputSchema.properties.action.enum, ["list", "send"]);
});
