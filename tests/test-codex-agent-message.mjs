// Агент Codex пишет коллегам по проекту инструментом моста AgentMessage
// (codex-bridge/agent-message-tool.mjs): мост исполняет вызов вне песочницы от имени своего
// агента. Инструмент есть только у агента реестра и входит в отпечаток потока.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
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
    projects: [{ id: "shop", name: "Интернет-магазин", workDir: join(dir, "w") }, { id: "home", name: "Дом", workDir: join(dir, "h") }],
    agents: [
      { id: "artist", engine: "codex", project: "shop", purpose: "Художник" },
      { id: "producer", engine: "claude", project: "shop", purpose: "Продюсер", role: "план витрины" },
      { id: "cook", engine: "claude", project: "home", purpose: "Повар", role: "меню" },
    ],
  }));
  return { env, done: () => removeTestDir(dir) };
}

test("AgentMessage: list — коллеги проекта, send — сообщение в очередь получателя с ответом командой Claude", async () => {
  const { env, done } = sandbox();
  try {
    const list = await executeAgentMessage({ action: "list" }, { env, agentId: "artist" });
    assert.equal(list.success, true);
    assert.match(list.text, /producer «Продюсер» — план витрины/);
    assert.match(list.text, /cook «Повар» — проект «Дом»/, "агент другого проекта — в списке, без роли");
    assert.doesNotMatch(list.text, /меню/);
    const sent = await executeAgentMessage({ action: "send", to: "producer", text: "Картинки товаров 1–10 готовы" }, { env, agentId: "artist" });
    assert.equal(sent.success, true, sent.text);
    const prompt = formatPrompt(readInbox("producer", env));
    assert.match(prompt, /Пишет «Художник» \(artist\)[^]*Картинки товаров 1–10 готовы[^]*send --to artist/);
    // И агенту другого проекта.
    assert.equal((await executeAgentMessage({ action: "send", to: "cook", text: "Ужин в 7" }, { env, agentId: "artist" })).success, true);
    assert.match(formatPrompt(readInbox("cook", env)), /агент другого проекта — «Интернет-магазин»[^]*Ужин в 7/);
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

test("AgentMessage: адрес «liver:» — просьба о самой панели, от имени агента; отказ — текстом модели", async () => {
  const { env, done } = sandbox();
  try {
    const asked = [];
    const ask = async (action, options) => { asked.push([action, options.caller]); return "asked"; };
    assert.deepEqual(await executeAgentMessage({ action: "send", to: "liver:", text: "restart" }, { env, agentId: "artist", ask }), { success: true, text: "asked" });
    assert.deepEqual(asked, [["restart", { kind: "agent", agentId: "artist" }]]);
    // Без подмены: фоновой службы в песочнице нет.
    const refused = await executeAgentMessage({ action: "send", to: "liver:", text: "restart" }, { env, agentId: "artist" });
    assert.deepEqual([refused.success, refused.text.length > 0], [false, true]);
  } finally { done(); }
});

test("AgentMessage: изолированный проект закрыт и в списке, и для сообщения", async () => {
  const { env, done } = sandbox();
  try {
    const file = join(env.AGENT_CONSOLE_HOME, "config.json");
    const config = JSON.parse(readFileSync(file, "utf8"));
    config.projects[1].isolated = true;
    writeFileSync(file, JSON.stringify(config));
    const list = await executeAgentMessage({ action: "list" }, { env, agentId: "artist" });
    assert.ok(list.text.includes("producer") && !list.text.includes("cook"), list.text);
    const refused = await executeAgentMessage({ action: "send", to: "cook", text: "Ужин в 7" }, { env, agentId: "artist" });
    assert.equal(refused.success, false);
    assert.deepEqual(readInbox("cook", env), []);
  } finally { done(); }
});

test("мост: AgentMessage — только у агента реестра, среди инструментов панели", () => {
  const bridge = readFileSync(join(root, "codex-bridge", "bridge.mjs"), "utf8");
  assert.match(bridge, /process\.env\.AGENT_CONSOLE_AGENT_ID\?\.trim\(\) \? \[AGENT_MESSAGE_TOOL, PANEL_TIMERS_TOOL\] : \[\]/);
  assert.match(bridge, /startPanelTools\(\{ stateDir, tools: panelTools/);
  assert.equal(AGENT_MESSAGE_TOOL.name, "AgentMessage");
  assert.deepEqual(AGENT_MESSAGE_TOOL.inputSchema.properties.action.enum, ["list", "send"]);
});
