// Управление компьютером в общем режиме: кому положено (console-core/computer-access.mjs) и
// MCP-сервер claude-router/computer-mcp.mjs с остановкой Ctrl+Esc до нового сообщения владельца.
import test from "node:test";
import { COMPUTER_TOOLS, computerInstructions } from "../claude-router/computer.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync, utimesSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

import { computerAccess } from "../console-core/computer-access.mjs";
import { applyReplyPatch } from "../console-core/plugin-reply-patch.mjs";

const SERVER = fileURLToPath(new URL("../claude-router/computer-mcp.mjs", import.meta.url));
const FAKE = fileURLToPath(new URL("./fixtures/fake-computer.mjs", import.meta.url));
const list = (people, extra = {}) => JSON.stringify({ dmPolicy: "allowlist", allowFrom: people, groups: {}, ...extra });

test("компьютер в общем режиме — только агенту, которому пишет один владелец", () => {
  assert.equal(computerAccess({ snapshot: list(["42"]), ownerId: "42" }).enabled, true);
  assert.equal(computerAccess({ snapshot: list(["42", "7"]), ownerId: "42" }).enabled, false, "есть второй человек");
  assert.equal(computerAccess({ snapshot: list(["7"]), ownerId: "42" }).enabled, false, "пишет не владелец");
  assert.equal(computerAccess({ snapshot: list(["42"], { groups: { "-100": {} } }), ownerId: "42" }).enabled, false, "агент в группе");
  assert.equal(computerAccess({ snapshot: list(["42"], { dmPolicy: "pairing" }), ownerId: "42" }).enabled, false, "личка не по списку");
  assert.equal(computerAccess({ snapshot: list(["42"], { dmPolicy: "pairing" }), ownerId: "42", staticMode: true }).enabled, true, "под 2FA плагин сводит pairing к allowlist");
  assert.equal(computerAccess({ snapshot: list(["42"]), ownerId: "" }).enabled, false, "нет 2FA");
  assert.equal(computerAccess({ snapshot: "", ownerId: "42" }).enabled, false, "нет сверенного списка");
});

test("плагин считает сообщения владельца для снятия остановки", () => {
  const src = "function safeName(s) { return s }\n        ...(imagePath ? { image_path: imagePath } : {}),\n";
  const { text, state } = applyReplyPatch(src);
  assert.equal(state, "patched");
  assert.match(text, /AGENT_CONSOLE_COMPUTER_SEQ/);
  assert.match(text, /String\(ctx\.from\?\.id \?\? ''\) === owner/);
});

function startServer(stateDir, env) {
  const child = spawn(process.execPath, [SERVER], { windowsHide: true,
    env: { ...process.env, AGENT_CONSOLE_TEST: "1", COMPUTER_STATE_DIR: stateDir, COMPUTER_DRIVER: JSON.stringify([process.execPath, FAKE]), ...env },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const waiting = new Map();
  createInterface({ input: child.stdout }).on("line", (line) => { const m = JSON.parse(line); waiting.get(m.id)?.(m); waiting.delete(m.id); });
  let id = 0;
  const rpc = (method, params = {}) => new Promise((resolve) => { id += 1; waiting.set(id, resolve); child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`); });
  const call = async (name, args = {}) => (await rpc("tools/call", { name, arguments: args })).result;
  return { rpc, call, close: () => child.kill() };
}

test("сервер общего режима: снимок, Ctrl+Esc закрывает компьютер до нового сообщения владельца", async () => {
  const dir = mkdtempSync(join(tmpdir(), "computer-shared-"));
  const log = join(dir, "ops.log");
  const stop = join(dir, "stop");
  const s = startServer(dir, { FAKE_COMPUTER_LOG: log, FAKE_COMPUTER_STOP_FILE: stop });
  try {
    const init = await s.rpc("initialize", { protocolVersion: "2024-11-05" });
    assert.equal(init.result.instructions, computerInstructions(), "как забрать управление — для этой системы");
    const tools = (await s.rpc("tools/list")).result.tools.map((t) => t.name);
    assert.deepEqual(tools, COMPUTER_TOOLS, "тот же набор, что у лички владельца, вместе с удержанием и сдвигом для игр");
    const held = await s.call("computer_hold", { keys: "w", screenshot: false });
    assert.match(held.content.at(-1).text, /Зажал w/);
    assert.match((await s.call("computer_done")).content.at(-1).text, /зажатое отпущено/);
    const shot = await s.call("computer_screenshot");
    assert.equal(shot.isError, undefined);
    assert.equal(shot.content[0].type, "image");
    writeFileSync(stop, "1");
    const stopped = await s.call("computer_click", { x: 10, y: 10 });
    assert.equal(stopped.isError, true);
    assert.match(stopped.content[0].text, /забрал управление/);
    assert.ok(existsSync(join(dir, "computer", "stopped")));
    const again = await s.call("computer_screenshot");
    assert.equal(again.isError, true, "до нового сообщения владельца — отказ без обращения к драйверу");
    writeFileSync(join(dir, "computer", "owner-seq"), "1");
    // Время файла на Linux — грубые часы ядра, оно может отстать от Date.now() остановки на
    // миллисекунды; настоящее сообщение владельца приходит через секунды — так и в тесте.
    utimesSync(join(dir, "computer", "owner-seq"), new Date(), new Date(Date.now() + 2000));
    const resumed = await s.call("computer_screenshot");
    assert.equal(resumed.isError, undefined, "новое сообщение владельца открывает компьютер");
    assert.ok(!existsSync(join(dir, "computer", "stopped")));
    const ops = readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l).op);
    // Снимает остановку у драйвера только сообщение владельца с известным временем (owner-seq
    // записан): при первом действии его нет — и resume нет.
    assert.equal(ops.filter((o) => o === "resume").length, 1, "resume — только после снятия остановки новым сообщением");
    assert.match((await s.call("computer_done")).content.at(-1).text, /снова у владельца/);
  } finally {
    s.close();
    removeTestDir(dir);
  }
});
