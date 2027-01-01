// Демон моделей после обновления панели (console-core/model-server/ensure.mjs, code-stamp.mjs): с прежним кодом
// заменяется вместе со сторожем и движком, с нынешним — нет; пока у агента ход или к модели обращаются — ждёт;
// чужой процесс с записанным номером не трогается. Настоящие процессы, движок — tests/fixtures/fake-llama.mjs.
import "./fixtures/clean-agent-env.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { STATUS_STALE_MS, statusPath } from "../console-core/agent-status.mjs";
import { codeOf, sameCode } from "../console-core/code-stamp.mjs";
import { REPLACE_QUIET_MS } from "../console-core/model-server/daemon.mjs";
import { ensureModelServer } from "../console-core/model-server/ensure.mjs";
import {
  DAEMON_SCRIPT, REPLACE_ARG, configFile, engineFile, issueAgentKey, logFile, readModelServer, stateFile, stopModelServer,
} from "../console-core/model-server/index.mjs";
import { pidAlive } from "../console-core/platform/processes.mjs";
import { removeTestDir } from "./helpers/cleanup.mjs";

const ROOT = join(import.meta.dirname, "..");
const FAKE = join(ROOT, "tests", "fixtures", "fake-llama.mjs");
const sha = (data) => createHash("sha256").update(data).digest("hex");
const put = (path, text) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); };

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), "model-replace-"));
  const data = join(dir, "data");
  const env = { ...process.env, AGENT_CONSOLE_HOME: join(data, "panel"), AGENT_CONSOLE_MODEL_ENGINE_RUNNER: "node", FAKE_LLAMA_RECORD: join(dir, "record.jsonl"),
    AGENT_CONSOLE_CLAUDE_CHANNELS: join(data, "agents", "claude"), AGENT_CONSOLE_CODEX_CHANNELS: join(data, "agents", "codex"), AGENT_CONSOLE_SECRETARY_HOME: join(data, "secretary") };
  const engineDir = join(data, "runtime", "llama", "b1-vulkan");
  mkdirSync(engineDir, { recursive: true });
  copyFileSync(FAKE, join(engineDir, "llama-server.mjs"));
  put(join(engineDir, "installed.json"), JSON.stringify({ version: 1, build: "b1", backend: "vulkan", target: "test", server: "llama-server.mjs", files: { "llama-server.mjs": sha(readFileSync(FAKE)) } }));
  put(join(data, "runtime", "models", "tiny-Q4.gguf"), "GGUF fake weights");
  put(configFile(env), JSON.stringify({ enabled: true, engine: "b1-vulkan", model: "tiny-Q4.gguf", template: "qwen35-panel", device: "Vulkan0", threads: 2, sleepIdleSeconds: 300, cacheRamMiB: 256 }));
  const s = { dir, env, children: [], said: "",
    record: () => (existsSync(env.FAKE_LLAMA_RECORD) ? readFileSync(env.FAKE_LLAMA_RECORD, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : []),
    /** Снимок супервизора: он жив и видит этих агентов. */
    fleet: (...agents) => put(statusPath(env), JSON.stringify({ writtenAt: new Date().toISOString(), supervisor: { pid: process.pid }, agents })),
    run: (args, options = {}) => { const child = spawn(process.execPath, args, { env, stdio: ["ignore", "ignore", "pipe"], windowsHide: true, ...options });
      child.stderr.setEncoding("utf8").on("data", (text) => { s.said += text; });
      s.children.push(child);
      return child;
    },
    async until(what, ready, timeoutMs = 60_000) {
      for (const end = Date.now() + timeoutMs; ;) {
        const got = ready();
        if (got) return got;
        if (Date.now() > end) assert.fail(`не дождались: ${what}\n${existsSync(logFile(env)) ? readFileSync(logFile(env), "utf8").split("\n").slice(-12).join("\n") : "журнала нет"}\nstderr: ${s.said.slice(-2000)}`);
        await sleep(50);
      }
    },
    ready: () => s.until("демон готов", () => { const now = readModelServer(env); return now.alive && now.status?.state === "ready" && now; }),
  };
  t.after(async () => {
    await stopModelServer(env);
    for (const pid of [...s.children.map((child) => child.pid), ...s.record().map((run) => run.pid)]) { try { process.kill(pid, "SIGKILL"); } catch { /* вышел */ } }
    removeTestDir(dir);
  });
  return s;
}

test("код процесса: он сам, всё, что он загружает, и данные рядом; остальные файлы панели его не меняют", (t) => {
  const root = mkdtempSync(join(tmpdir(), "code-stamp-"));
  t.after(() => removeTestDir(root));
  const file = (name, text) => put(join(root, name), text);
  file("core/main.mjs", 'import { a } from "./a.mjs";\nconst g = new URL("./guard.mjs", import.meta.url);\nimport "./gone.mjs";\n');
  file("core/a.mjs", 'import "./main.mjs"; readJson(join(here, "table.json"));\n');
  file("core/guard.mjs", "");
  file("core/table.json", "{}");
  file("core/other.mjs", "");
  const code = codeOf(["core/main.mjs"], { root });
  assert.deepEqual(code.files, ["core/a.mjs", "core/guard.mjs", "core/main.mjs", "core/table.json"]);
  file("core/other.mjs", "// правка");
  assert.equal(sameCode(code, { root }), true);
  for (const name of code.files) {
    const before = readFileSync(join(root, name), "utf8");
    file(name, `${before} `);
    assert.equal(sameCode(code, { root }), false, name);
    file(name, before);
  }
  assert.equal(sameCode(code, { root }), true);
  rmSync(join(root, "core/guard.mjs"));
  assert.equal(sameCode(code, { root }), false, "файла больше нет");
  for (const old of [undefined, null, "отпечаток", { stamp: code.stamp }]) assert.equal(sameCode(old, { root }), false, "кода не назвал");
});

test("код демона моделей — с его сторожем, шлюзом и таблицами, но без словарей, супервизора и того, кто его поднимает", () => {
  const { files } = codeOf(["console-core/model-server/daemon.mjs"]);
  for (const name of ["model-server/guard.mjs", "model-server/engine.mjs", "model-gateway/index.mjs", "engines.json", "deepseek.json"]) assert.ok(files.includes(`console-core/${name}`), name);
  assert.deepEqual(files.filter((name) => /^locales|service\/|timers(-cli)?\.mjs|model-server\/(ensure|cli)\.mjs/.test(name)), []);
});

test("ensure: меняет только демона с другим кодом и только без ходов; нет снимка супервизора — не трогает", (t) => {
  const s = setup(t);
  const calls = [];
  const ensure = (fleet) => ensureModelServer(s.env, { spawnImpl: (...args) => { calls.push(args[1]); return {}; }, ...(fleet ? { fleet: () => fleet } : {}) });
  const agents = (...list) => ({ running: true, agents: list });
  const place = (code) => put(stateFile(s.env), JSON.stringify({ pid: process.pid, beatMs: 60_000, ...(code ? { code } : {}) }));
  const code = codeOf(["console-core/model-server/daemon.mjs"]);
  place(code);
  assert.equal(ensure(agents()), "running", "код тот же");
  for (const old of [null, { ...code, stamp: "другой" }]) {
    place(old);
    assert.equal(ensure(), "running", "снимка нет — идут ли ходы, неизвестно");
    assert.equal(ensure({ running: false, agents: [] }), "running", "снимок стар");
    for (const state of ["working", "queued", "permission-wait"]) {
      assert.equal(ensure(agents({ kind: "local", state })), "running", state);
      assert.equal(ensure(agents({ kind: "deepseek", state: "limit", chats: [{ state: "idle" }, { state }] })), "running", `чат: ${state}`);
    }
    assert.deepEqual(calls.splice(0), []);
    assert.equal(ensure(agents({ kind: "local", state: "idle" }, { kind: "claude", state: "working" }, { kind: "codex", state: "working" })), "replacing", "ходы других движков не мешают");
    assert.deepEqual(calls.splice(0), [[DAEMON_SCRIPT, REPLACE_ARG, String(process.pid)]]);
  }
  assert.ok(REPLACE_QUIET_MS >= STATUS_STALE_MS, "ход, которого ещё нет в снимке, виден по обращению к шлюзу");
});

test("чужой процесс с номером демона не трогается ни заменой, ни остановкой", { timeout: 120_000 }, async (t) => {
  const s = setup(t);
  const stranger = s.run(["-e", "setTimeout(() => {}, 300000)"]);
  await s.until("процесс", () => stranger.pid && pidAlive(stranger.pid));
  put(stateFile(s.env), JSON.stringify({ pid: stranger.pid, beatMs: 600_000 }));
  const replacing = s.run([DAEMON_SCRIPT, REPLACE_ARG, String(stranger.pid)]);
  await s.until("новый демон вышел: место занято", () => replacing.exitCode !== null);
  assert.equal(replacing.exitCode, 0);
  await stopModelServer(s.env, { timeoutMs: 300 });
  assert.ok(pidAlive(stranger.pid));
  rmSync(stateFile(s.env)); // иначе уборка ждала бы, пока он выйдет
});

test("настоящие процессы: демон прежней версии меняется вместе со сторожем и движком, один раз и только свободный", { timeout: 300_000 }, async (t) => {
  const s = setup(t);
  // Прежняя версия панели: те же файлы, у сторожа другой код.
  const old = join(s.dir, "old");
  for (const name of ["console-core", "locales", "web-panel/public"]) cpSync(join(ROOT, name), join(old, name), { recursive: true });
  appendFileSync(join(old, "console-core", "model-server", "guard.mjs"), "// прежняя версия\n");
  s.run([join(old, "console-core", "model-server", "daemon.mjs")]);
  const first = await s.ready();
  const before = JSON.parse(readFileSync(engineFile(s.env), "utf8"));

  s.fleet({ key: "local:helper", kind: "local", state: "working" });
  assert.equal(ensureModelServer(s.env), "running", "идёт ход");

  // Снимок говорит «ходов нет», а к модели только что обращались: отказывает сам демон.
  const key = await issueAgentKey("helper", s.env);
  const status = await new Promise((done, fail) => {
    const body = JSON.stringify({ model: "tiny-q4", stream: true, input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "привет" }] }] });
    http.request({ host: "127.0.0.1", port: first.gatewayPort, path: "/v1/responses", method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json", "content-length": Buffer.byteLength(body) } },
      (res) => { res.resume().on("end", () => done(res.statusCode)); }).on("error", fail).end(body);
  });
  assert.equal(status, 200);
  assert.equal(await stopModelServer(s.env, { quietMs: 600_000 }), false);
  assert.equal(await stopModelServer(s.env, { quietMs: 0, pid: first.pid + 1 }), false, "просьба к другому демону");
  assert.equal(readModelServer(s.env).pid, first.pid);

  // Модель замолчала на REPLACE_QUIET_MS — супервизор, обходя раз за разом, его меняет.
  let nextPass = 0;
  const second = await s.until("новый демон", () => {
    if (Date.now() > nextPass && readModelServer(s.env).pid === first.pid) {
      nextPass = Date.now() + 5_000;
      s.fleet({ key: "local:helper", kind: "local", state: "idle" });
      ensureModelServer(s.env);
    }
    const now = readModelServer(s.env);
    return now.alive && now.pid !== first.pid && now.status?.state === "ready" && now;
  }, 150_000);
  await s.until("прежние процессы сняты", () => ![first.pid, before.guard, before.engine].some(pidAlive));
  assert.ok(sameCode(second.code));
  assert.equal(second.gatewayPort, first.gatewayPort, "адрес шлюза прежний");

  for (let i = 0; i < 5; i++) { assert.equal(ensureModelServer(s.env), "running"); await sleep(300); }
  assert.equal(readModelServer(s.env).pid, second.pid, "второй раз не меняется");
  assert.equal(s.record().length, 2, "модель загружалась дважды: до замены и после");
});
