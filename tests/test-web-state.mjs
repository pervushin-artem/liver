// Снимок панели (GET /api/state, web-panel/server-state.mjs): общее для всех агентов читается с
// диска один раз на ответ, отозванный доступ виден следующему запросу; замер tools/measure-state.mjs.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { beginEnrollment, confirmEnrollment, readProjection, writeApproval } from "../console-core/guard.mjs";
import { guardKindOf } from "../console-core/engines.mjs";
import { configPath, stateDirOf } from "../console-core/paths.mjs";
import { saveTimers } from "../console-core/timers.mjs";
import { base32Decode, totp } from "../console-core/totp.mjs";
import { launchAuthorization } from "../web-panel/auth.mjs";
import { startServer } from "../web-panel/server.mjs";
import { parseArgs } from "../tools/measure-state.mjs";
import { cleanEnv, cleanPanelOptions } from "./helpers/clean-machine.mjs";
import { removeTestDir } from "./helpers/cleanup.mjs";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");
const SECRET = "test-secret-value-1234567890";
const OWNER = "1001";

/** Панель с count агентами (Claude и Codex через одного): 2FA включена, списки одобрены, у каждого таймер. */
async function withAgents(count, run) {
  const root = fs.mkdtempSync(join(tmpdir(), "ac-state-"));
  const env = cleanEnv(root);
  let server = null;
  try {
    const now = Date.now();
    confirmEnrollment(env, totp(base32Decode(beginEnrollment(env, { ownerUserId: OWNER, now }).secret), now / 1000), now);
    const agents = Array.from({ length: count }, (_, i) => ({ id: `a${i}`, engine: i % 2 ? "codex" : "claude", project: "p" }));
    fs.writeFileSync(configPath(env), JSON.stringify({ version: 1, projects: [{ id: "p", name: "P", workDir: root }], agents }));
    for (const agent of agents) {
      const dir = stateDirOf(agent, env);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(join(dir, "access.json"), JSON.stringify({ dmPolicy: "allowlist", allowFrom: [OWNER], groups: {} }));
      const kind = guardKindOf(agent.engine);
      writeApproval(env, kind, agent.id, readProjection(kind, agent.id, { env }).projection, "test");
    }
    const at = new Date(now).toISOString();
    saveTimers({ version: 1, timers: agents.map((agent, i) => ({
      id: `t-${String(i).padStart(8, "0")}`, agent: agent.id, title: "T", prompt: "p", enabled: true, until: null, whenOffline: "skip",
      schedule: { kind: "interval", everyMinutes: 60, anchor: at }, createdAt: at, createdBy: "operator", nextFireAt: new Date(now + 3600_000).toISOString(),
    })) }, env);
    const started = await startServer({ env, port: 0, secret: SECRET, samePeer: async () => true, ...cleanPanelOptions() });
    server = started.server;
    const base = `http://127.0.0.1:${started.port}`;
    const { url } = await (await fetch(`${base}/api/launch-code`, { method: "POST", headers: { Authorization: launchAuthorization(SECRET).header } })).json();
    const entered = await fetch(url, { redirect: "manual" });
    const headers = { Cookie: entered.headers.get("set-cookie").split(";")[0], "X-CSRF-Token": /#k=(.+)$/.exec(entered.headers.get("location"))[1] };
    await run({ env, state: async () => (await fetch(`${base}/api/state`, { headers })).json() });
  } finally {
    if (server) { server.closeAllConnections(); await new Promise((done) => server.close(done)); }
    removeTestDir(root);
  }
}

/** Сколько раз за run() прочитан каждый файл: путь от каталога консоли → число (подмена fs.readFileSync). */
async function readsDuring(env, run) {
  const real = fs.readFileSync;
  const reads = {};
  fs.readFileSync = function counting(path, ...rest) { const name = relative(env.AGENT_CONSOLE_HOME, String(path)).replaceAll("\\", "/"); reads[name] = (reads[name] ?? 0) + 1; return real.call(this, path, ...rest); };
  syncBuiltinESMExports();
  try { await run(); } finally { fs.readFileSync = real; syncBuiltinESMExports(); }
  return reads;
}

test("общее для агентов читается один раз на ответ: от числа агентов зависят только их собственные файлы", async () => {
  const seen = {};
  for (const count of [2, 6]) {
    await withAgents(count, async ({ env, state }) => {
      await state();   // первый ответ грузит словари и каталоги
      let body;
      seen[count] = await readsDuring(env, async () => { body = await state(); });
      assert.deepEqual(body.agents.map((a) => a.access.guard.state), Array(count).fill("approved"));
      assert.deepEqual([body.timers.length, new Set(body.timers.map((timer) => timer.state)).size], [count, 1]);
      // Негатив-контроль счёта: файлы самих агентов видны и растут с их числом.
      assert.ok(Object.keys(seen[count]).filter((name) => name.endsWith("/access.json")).length === count, Object.keys(seen[count]).join(", "));
    });
  }
  for (const name of ["config.json", "security/approved.json", "security/guard.key", "timers.json"]) assert.deepEqual([name, seen[2][name], seen[6][name]], [name, 1, 1]);
  // Секрет 2FA и настройки читает ещё и сводка 2FA сессии — но не каждый агент.
  for (const name of ["security/totp.json", "settings.json"]) assert.equal(seen[6][name], seen[2][name], name);
});

test("одобрение отозвано между запросами — следующий же снимок не показывает агента разрешённым", async () => {
  await withAgents(3, async ({ env, state }) => {
    const states = async () => (await state()).agents.map((a) => a.access.guard.state);
    assert.deepEqual(await states(), ["approved", "approved", "approved"]);
    writeApproval(env, "claude", "a0", { dmPolicy: "allowlist", allowFrom: [], groups: {}, mentionPatterns: [] }, "test");
    assert.deepEqual(await states(), ["drift", "approved", "approved"]);
    fs.rmSync(join(env.AGENT_CONSOLE_HOME, "security", "guard.key"));
    assert.deepEqual(await states(), ["tampered", "tampered", "tampered"], "ключ удалили — не «одобрено» по прежнему чтению");
  });
});

test("замер снимка панели (tools/measure-state.mjs): параметры; короткий прогон идёт и сам сверяет ответ", () => {
  assert.deepEqual(parseArgs(["--agents", "2,5", "--label", "x"]), { root: parseArgs([]).root, agents: [2, 5], label: "x" });
  assert.deepEqual(parseArgs([]).agents, [20, 60]);
  for (const bad of [["--agents", "0"], ["--agents", "two"], ["--agents"], ["--other", "1"]]) assert.throws(() => parseArgs(bad));
  const out = execFileSync(process.execPath, [join(REPO, "tools", "measure-state.mjs"), "--agents", "2,4", "--label", "test"], { encoding: "utf8", windowsHide: true, timeout: 150_000 });
  for (const count of [2, 4]) assert.match(out, new RegExp(`^panel state test: ${count} agents: response [\\d.]+ ms \\(worst [\\d.]+ ms\\), \\d+ file reads, \\d+ stat/readdir$`, "m"));
  assert.match(out, /^panel code check test: thread blocked [\d.]+ ms at most, \d+ file reads, \d+ stat\/readdir$/m);
});
