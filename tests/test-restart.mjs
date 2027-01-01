// Перезапуск панели (web-panel/restart.mjs, web-panel/restart-launch.mjs): сервер выходит,
// только убедившись, что помощник запущен; помощник пишет журнал шагов и ошибок; не начался
// перезапуск — сервер работает дальше и говорит почему. 27.12.2026 на Windows помощник
// пропал молча: сервера не стало, служба осталась прежней, окно — на старой странице.

import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { exited, pidGone, removeTestDir } from "./helpers/cleanup.mjs";
import { EventEmitter } from "node:events";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { launchRestartHelper, restartMethods, restartReadyFile, startProcessCommand, takeRestartLock } from "../web-panel/restart-launch.mjs";
import { openRestartLog } from "../web-panel/restart-log.mjs";
import { restartLogName, runRestart } from "../web-panel/restart.mjs";

const FIXTURE = fileURLToPath(new URL("./fixtures/restart-ready.mjs", import.meta.url));
const RESTART = fileURLToPath(new URL("../web-panel/restart.mjs", import.meta.url));

function withHome(fn) {
  const root = mkdtempSync(join(tmpdir(), "ac-restart-"));
  const env = { ...process.env, AGENT_CONSOLE_HOME: join(root, "panel"), AGENT_CONSOLE_CLAUDE_CHANNELS: join(root, "claude"), AGENT_CONSOLE_CODEX_CHANNELS: join(root, "codex"), AGENT_CONSOLE_SECRETARY_HOME: join(root, "secretary"), USERPROFILE: root, HOME: root };
  for (const name of ["RESTART_FIXTURE_SILENT", "RESTART_FIXTURE_LATE", "RESTART_FIXTURE_WRONG_TOKEN"]) delete env[name];
  mkdirSync(env.AGENT_CONSOLE_HOME, { recursive: true });
  return Promise.resolve(fn({ root, env })).finally(() => removeTestDir(root));
}

test("помощник запущен и подтвердил готовность — сервер может выходить; метка убрана", async () => {
  await withHome(async ({ env }) => {
    const result = await launchRestartHelper({ env, serverPid: 1, script: FIXTURE, readyTimeoutMs: 15_000 });
    assert.equal(result.method, "detached");
    assert.ok(Number.isInteger(result.pid));
    assert.equal(existsSync(restartReadyFile(env)), false, "метка готовности не остаётся");
  });
});

test("обычный запуск не удался (spawn 'error') — второй, более отвязанный способ; сервер не падает", async () => {
  await withHome(async ({ env }) => {
    const realSpawn = spawn;
    const spawnImpl = (program, args, options) => {
      if (options.detached) {
        const fake = new EventEmitter();
        fake.unref = () => {};
        setImmediate(() => fake.emit("error", Object.assign(new Error("spawn EACCES"), { code: "EACCES" })));
        return fake;
      }
      return realSpawn(program, args, { windowsHide: true, ...options });
    };
    const result = await launchRestartHelper({ env, serverPid: 1, script: FIXTURE, spawnImpl, readyTimeoutMs: 20_000 });
    assert.equal(result.method, restartMethods()[1]);
  });
});

test("второй способ: pid помощника берётся из вывода, даже если выход программы пришёл раньше вывода", async () => {
  await withHome(async ({ env }) => {
    const victims = [];
    const spawnImpl = (program, args, options) => {
      const fake = new EventEmitter();
      fake.unref = () => {};
      fake.kill = () => {};
      if (options.detached) {
        setImmediate(() => fake.emit("error", Object.assign(new Error("spawn EACCES"), { code: "EACCES" })));
        return fake;
      }
      // Как у настоящего процесса: exit — до того, как поток вывода отдал данные и закрылся.
      fake.stdout = new EventEmitter();
      setImmediate(() => { fake.emit("exit", 0); fake.stdout.emit("data", "424242\n"); fake.stdout.emit("end"); fake.emit("close", 0); });
      return fake;
    };
    await assert.rejects(launchRestartHelper({ env, serverPid: 1, script: FIXTURE, spawnImpl, readyTimeoutMs: 200, kill: (pid) => victims.push(pid) }));
    assert.deepEqual(victims, [424242], "незапустившийся помощник второго способа завершён по своему pid");
  });
});

test("помощник не подтвердил ни одним способом — ошибка с причинами, сервер не выходит", async () => {
  await withHome(async ({ env }) => {
    const silent = { ...env, RESTART_FIXTURE_SILENT: "1" };
    await assert.rejects(launchRestartHelper({ env: silent, serverPid: 1, script: FIXTURE, readyTimeoutMs: 600 }), (error) => {
      assert.equal(error.key, "server.restart_not_started");
      for (const method of restartMethods()) assert.match(error.params.details, new RegExp(`${method}:`));
      return true;
    });
  });
});

test("способы запуска по системам; Start-Process берёт пути с пробелами в кавычках", () => {
  assert.deepEqual(restartMethods("win32"), ["detached", "start-process"]);
  assert.deepEqual(restartMethods("linux"), ["detached", "nohup"]);
  assert.deepEqual(restartMethods("darwin"), ["detached", "nohup"]);
  const command = startProcessCommand("C:\\Program Files\\nodejs\\node.exe", ["C:\\Liver app\\web-panel\\restart.mjs", "--wait-pid", "12"]);
  assert.match(command, /-FilePath 'C:\\Program Files\\nodejs\\node\.exe'/);
  assert.match(command, /-ArgumentList '"C:\\Liver app\\web-panel\\restart\.mjs" "--wait-pid" "12"'/);
  assert.match(command, /-WindowStyle Hidden -PassThru/);
});

/** Подставные шаги перезапуска: что вызвано и в каком порядке. */
function fakeDeps({ running = true, openFails = 0, appInstalled = true, readyFile } = {}) {
  const calls = [];
  let fleetRunning = running;
  let fails = openFails;
  return {
    calls,
    deps: {
      readyFile: () => readyFile,
      openPanel: async (options) => { calls.push(["openPanel", options]); if (fails-- > 0) throw new Error("not started"); },
      readFleetStatus: () => ({ running: fleetRunning }),
      enqueueCommand: (_env, command) => { calls.push(["command", command.action]); return "id1"; },
      waitForCommandResult: async () => { fleetRunning = false; return { ok: true }; },
      ensureSupervisor: async () => { calls.push(["ensureSupervisor"]); return "started"; },
      desktopAppInstalled: () => appInstalled,
      openDesktopApp: () => calls.push(["openDesktopApp"]),
    },
  };
}

test("перезапуск: метка готовности, сразу новый сервер (без браузера и без службы), потом служба, потом окно", async () => {
  await withHome(async ({ env, root }) => {
    const readyFile = join(root, "ready.json");
    const { calls, deps } = fakeDeps({ readyFile });
    const lines = [];
    const ok = await runRestart({ env, argv: ["node", "restart.mjs", "--ready", "tok123"], deps, log: (step, text) => lines.push(text ? `${step}: ${text}` : step) });
    assert.equal(ok, true);
    assert.equal(JSON.parse(readFileSync(readyFile, "utf8")).token, "tok123");
    assert.deepEqual(calls.map((c) => c[0] === "command" ? `command:${c[1]}` : c[0]), ["openPanel", "command:quit", "ensureSupervisor", "openDesktopApp"]);
    assert.equal(calls[0][1].supervise, false);
    assert.equal(calls[0][1].openBrowser, false, "после перезапуска браузер не открывается");
    for (const step of ["ready", "server up", "service: quit sent", "service: stopped", "app opened", "done"]) assert.ok(lines.some((l) => l.startsWith(step)), `в журнале «${step}»: ${lines.join(" | ")}`);
  });
});

test("--no-browser — окно не трогается; службы не было — quit не шлётся", async () => {
  await withHome(async ({ env, root }) => {
    const { calls, deps } = fakeDeps({ running: false, readyFile: join(root, "r.json") });
    assert.equal(await runRestart({ env, argv: ["node", "restart.mjs", "--no-browser"], deps, log: () => {} }), true);
    assert.deepEqual(calls.map((c) => c[0]), ["openPanel", "ensureSupervisor"]);
  });
});

test("новый сервер не поднялся и со второй попытки — false, ошибки в журнале, службу не поднимаем", async () => {
  await withHome(async ({ env, root }) => {
    const { calls, deps } = fakeDeps({ openFails: 2, readyFile: join(root, "r.json") });
    const lines = [];
    assert.equal(await runRestart({ env, argv: ["node", "restart.mjs"], deps, log: (step, text) => lines.push(`${step}: ${text}`) }), false);
    assert.equal(lines.filter((l) => l.startsWith("error: server start")).length, 2);
    assert.ok(lines.some((l) => l.startsWith("failed")));
    assert.equal(calls.some((c) => c[0] === "ensureSupervisor"), false);
    assert.equal(calls.some((c) => c[0] === "command"), false, "прежняя служба не останавливается: нового сервера нет");
    assert.ok(lines.some((l) => l.startsWith("service: left running")));
  });
});

test("журнал: строка на шаг со временем и pid; большой — уходит в .1", async () => {
  await withHome(async ({ root }) => {
    const file = join(root, "logs", restartLogName);
    const log = openRestartLog(file);
    log("start", "x");
    assert.match(readFileSync(file, "utf8"), /^\d{4}-\d\d-\d\dT[^ ]+ \[\d+\] start: x\n$/);
    writeFileSync(file, "a".repeat(300 * 1024));
    openRestartLog(file)("again");
    assert.ok(existsSync(`${file}.1`));
    assert.match(readFileSync(file, "utf8"), /again/);
  });
});

// server.log открыт, пока сервер работает (неделями): предел — и перед каждой записью, а
// обработчик, падающий на каждом опросе, не заполняет журнал одной и той же строкой.
test("журнал сервера: растёт — уходит в .1 и во время работы; та же строка за минуту — один раз", async () => {
  await withHome(async ({ root }) => {
    const file = join(root, "logs", "server.log");
    let clock = 1_000_000;
    const log = openRestartLog(file, { repeatMs: 60_000, now: () => clock });
    log("GET /api/status", "Error: boom");
    log("GET /api/status", "Error: boom");
    clock += 59_000;
    log("GET /api/status", "Error: boom");
    log("GET /api/agents", "Error: boom");
    log("GET /api/status", "Error: other");
    let lines = readFileSync(file, "utf8").trim().split("\n");
    assert.equal(lines.length, 3, lines.join("\n"));
    clock += 1_000;
    log("GET /api/status", "Error: boom");
    lines = readFileSync(file, "utf8").trim().split("\n");
    assert.equal(lines.filter((l) => l.endsWith("GET /api/status: Error: boom")).length, 2, "через минуту — снова");
    // Тот же открытый журнал: перевалил за 256 КБ — следующая запись уходит в новый файл.
    writeFileSync(file, "a".repeat(300 * 1024));
    log("GET /api/x", "late");
    assert.equal(readFileSync(`${file}.1`, "utf8").length, 300 * 1024);
    assert.match(readFileSync(file, "utf8"), /^\S+ \[\d+\] GET \/api\/x: late\n$/);
    // Без repeatMs (restart.log) повторы пишутся: шаги перезапуска считаются.
    const steps = openRestartLog(join(root, "logs", "steps.log"));
    steps("error: server start"); steps("error: server start");
    assert.equal(readFileSync(join(root, "logs", "steps.log"), "utf8").trim().split("\n").length, 2);
  });
});

test("настоящий restart.mjs: порт занят чужим — сервер не поднят, причина в restart.log каталога консоли", async () => {
  await withHome(async ({ env }) => {
    const foreign = createServer((_req, res) => { res.writeHead(200, { "Content-Type": "application/json" }); res.end("{\"ok\":true}"); });
    await new Promise((r) => foreign.listen(0, "127.0.0.1", r));
    try {
      writeFileSync(join(env.AGENT_CONSOLE_HOME, "web-panel.json"), JSON.stringify({ port: foreign.address().port, secret: "restart-test-secret-0123456789" }));
      const code = await new Promise((resolve) => {
        execFile(process.execPath, [RESTART, "--no-browser", "--ready", "tokreal"], { env, timeout: 60_000, windowsHide: true }, (error) => resolve(error ? error.code : 0));
      });
      assert.equal(code, 1, "перезапуск не удался — код выхода 1");
      const log = readFileSync(join(env.AGENT_CONSOLE_HOME, restartLogName), "utf8");
      for (const step of ["start", "ready", "error: server start (attempt 1)", "error: server start (attempt 2)", "service: left running (no new server)", "failed: server not started"]) {
        assert.ok(log.includes(step), `в журнале «${step}»:\n${log}`);
      }
      assert.equal(JSON.parse(readFileSync(restartReadyFile(env), "utf8")).token, "tokreal", "метка готовности — до перезапуска");
    } finally { foreign.close(); }
  });
});

test("новый модуль панели не загрузился — и это в restart.log: сам restart.mjs держится только на node:", async () => {
  const imports = (path) => [...readFileSync(path, "utf8").matchAll(/^import [^;]*? from "([^"]+)"/gm)].map((m) => m[1]).filter((from) => !from.startsWith("node:"));
  assert.deepEqual(imports(RESTART), ["../console-core/platform/is-main.mjs"]);
  assert.deepEqual(imports(join(dirname(RESTART), "..", "console-core", "platform", "is-main.mjs")), []);
  await withHome(async ({ env }) => {
    // file-lock.mjs сломан: его берут и общий журнал, и замок помощника.
    const hook = 'export async function load(url, context, next) { if (url.endsWith("/file-lock.mjs")) throw new Error("сломанный модуль"); return next(url, context); }';
    const register = `data:text/javascript,${encodeURIComponent(`import { register } from "node:module"; register("data:text/javascript,${encodeURIComponent(hook)}");`)}`;
    const code = await new Promise((resolve) => {
      execFile(process.execPath, ["--import", register, RESTART, "--no-browser"], { env, timeout: 60_000, windowsHide: true }, (error) => resolve(error ? error.code : 0));
    });
    assert.equal(code, 1);
    const log = readFileSync(join(env.AGENT_CONSOLE_HOME, restartLogName), "utf8");
    for (const step of ["error: log module: Error: сломанный модуль", "start: node", "error: modules: Error: сломанный модуль"]) assert.ok(log.includes(step), `в журнале «${step}»:\n${log}`);
  });
});

/** Процесс, который просто живёт, пока его не завершат. */
function sleeper() {
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore", windowsHide: true });
  const gone = new Promise((r) => child.once("exit", r));
  return { child, gone, stop: () => { try { child.kill(); } catch { /* вышел */ } } };
}

test("запоздавший помощник не оживает: перед отказом завершается и по своему pid, и по pid из метки", async () => {
  await withHome(async ({ env, root }) => {
    // Помощник опаздывает, пока идёт тест: сколько бы ни шёл запуск, засчитанный неудачным завершён
    // раньше, чем поставил метку. Ждём не время, а выхода каждого: ушёл — метку уже не поставит.
    const late = { ...env, RESTART_FIXTURE_LATE: root };
    const killed = [];
    const kill = (pid) => { killed.push(pid); process.kill(pid); };
    await assert.rejects(launchRestartHelper({ env: late, serverPid: 1, script: FIXTURE, readyTimeoutMs: 400, kill }), /restart_not_started|не начался|did not start/);
    assert.equal(killed.length, restartMethods().length, `каждый способ запуска — свой помощник, и каждый завершён: ${killed}`);
    for (const pid of killed) assert.ok(await pidGone(pid), `завершённый помощник ${pid} вышел`);
    assert.equal(existsSync(restartReadyFile(env)), false, "завершённый помощник метку уже не поставил");
    // pid неизвестен (спрятан), но помощник поставил метку с чужим токеном и своим pid — завершается по ней.
    // «Запущен» говорим, когда метка уже стоит: успел ли помощник, не зависит от скорости машины.
    const wrong = { ...env, RESTART_FIXTURE_WRONG_TOKEN: "1" };
    const hidden = [];
    const spawnImpl = (program, args, options) => {
      const real = spawn(program, args, { windowsHide: true, ...options });
      if (!options.detached) return real;
      hidden.push(real);
      const proxy = new EventEmitter();
      proxy.unref = () => real.unref();
      const marked = () => { try { return JSON.parse(readFileSync(restartReadyFile(env), "utf8")).pid === real.pid; } catch { return false; } };
      const poll = setInterval(() => { if (marked() || real.exitCode !== null) { clearInterval(poll); proxy.emit("spawn"); } }, 50);
      real.once("error", (e) => proxy.emit("error", e));
      return proxy;
    };
    await assert.rejects(launchRestartHelper({ env: wrong, serverPid: 1, script: FIXTURE, spawnImpl, readyTimeoutMs: 400 }));
    await exited(hidden[0], { what: "помощник с чужой меткой" });
    assert.notEqual(hidden[0].signalCode ?? hidden[0].exitCode, 0, "завершён, а не вышел сам");
  });
});

test("замок: помощник один за раз; замок упавшего или старого помощника берётся заново", async () => {
  await withHome(async ({ root }) => {
    const file = join(root, "runtime", "restart.lock");
    mkdirSync(join(root, "runtime"), { recursive: true });
    const leave = (ageMs) => {
      writeFileSync(file, JSON.stringify({ pid: 999999, at: Date.now() - ageMs }));
      const at = new Date(Date.now() - ageMs);
      utimesSync(file, at, at);
    };
    leave(5000);
    assert.equal(takeRestartLock(file, { isAlive: () => true }), null, "живой другой помощник");
    // Двое разом сочли помощника умершим: берёт один, второй видит уже его замок.
    let second;
    const overtaken = () => {
      if (second) return false;
      second = takeRestartLock(file, { isAlive: () => false });
      utimesSync(file, new Date(), new Date(Date.now() + 900)); // его замок свеж, сколько бы ни стояла машина
      return false;
    };
    const first = takeRestartLock(file, { isAlive: overtaken });
    assert.ok(second);
    assert.equal(first, null, "брошенный замок взял один");
    second();
    assert.equal(existsSync(file), false);
    leave(11 * 60_000);
    const old = takeRestartLock(file, { isAlive: () => true });
    assert.ok(old, "замок старше 10 минут");
    old();
    assert.equal(existsSync(file), false);
  });
});

test("второй помощник при живом первом выходит, ничего не тронув", async () => {
  await withHome(async ({ env, root }) => {
    const other = sleeper();
    try {
      const readyFile = join(root, "runtime", "restart-ready.json");
      mkdirSync(join(root, "runtime"), { recursive: true });
      writeFileSync(join(root, "runtime", "restart.lock"), JSON.stringify({ pid: other.child.pid, at: Date.now() }));
      const { calls, deps } = fakeDeps({ readyFile });
      const lines = [];
      assert.equal(await runRestart({ env, argv: ["node", "restart.mjs", "--ready", "t"], deps, log: (step) => lines.push(step) }), false);
      assert.deepEqual(calls, []);
      assert.equal(existsSync(readyFile), false, "метки готовности нет — сервер не выйдет");
      assert.ok(lines.includes("another restart is running, leaving"));
    } finally { other.stop(); await other.gone; }
  });
});

test("прежний сервер не вышел (отказался от перезапуска) — помощник его не убивает и ничего не делает", async () => {
  await withHome(async ({ env, root }) => {
    const server = sleeper();
    try {
      const { calls, deps } = fakeDeps({ readyFile: join(root, "r.json") });
      const lines = [];
      assert.equal(await runRestart({ env, argv: ["node", "restart.mjs", "--wait-pid", String(server.child.pid)], deps, exitWaitMs: 400, log: (step) => lines.push(step) }), false);
      assert.deepEqual(calls, []);
      assert.equal(server.child.exitCode, null, "сервер жив");
      assert.ok(lines.includes("old server still running: restart cancelled"));
      assert.equal(existsSync(join(root, "restart.lock")), false, "замок снят");
    } finally { server.stop(); await server.gone; }
  });
});

// Права администратора на Windows (console-core/elevation.mjs): нужны другие права — шаги делает задача.
function viaTaskDeps({ readyFile, taskStarts = true, serverUp = true, target = "\\Liver\\Liver-x", left = [] }) {
  const { calls, deps } = fakeDeps({ readyFile });
  Object.assign(deps, {
    relaunchTarget: () => { calls.push(["relaunchTarget"]); return target; },
    closeDesktopApp: async () => { calls.push(["closeDesktopApp"]); return { closed: [1], left }; },
    runTask: (name) => { calls.push(["runTask", name]); return taskStarts; },
    panelRunning: async () => serverUp,
    viaTaskArg: "--liver-via-task",
    openDesktopApp: (options) => calls.push(["openDesktopApp", options.args]),
  });
  return { calls, deps };
}

test("права меняются: окно закрыто, служба остановлена, задача запущена, сервер поднимает её программа", async () => {
  await withHome(async ({ env, root }) => {
    const { calls, deps } = viaTaskDeps({ readyFile: join(root, "r.json") });
    const lines = [];
    assert.equal(await runRestart({ env, argv: ["node", "restart.mjs"], deps, log: (step, text) => lines.push(`${step} ${text}`), serverWaitMs: 2000 }), true);
    assert.deepEqual(calls.map((c) => c[0] === "command" ? `command:${c[1]}` : c[0]), ["relaunchTarget", "closeDesktopApp", "command:quit", "runTask"]);
    assert.equal(calls.find((c) => c[0] === "runTask")[1], "\\Liver\\Liver-x");
    assert.ok(lines.some((l) => l.startsWith("server up (task)")), lines.join(" | "));
  });
});

test("задача не запустилась или сервер не встал — как обычно, без задачи, окно с меткой «не уходить в задачу»", async () => {
  for (const variant of [{ taskStarts: false }, { serverUp: false }]) {
    await withHome(async ({ env, root }) => {
      const { calls, deps } = viaTaskDeps({ readyFile: join(root, "r.json"), ...variant });
      assert.equal(await runRestart({ env, argv: ["node", "restart.mjs"], deps, log: () => {}, serverWaitMs: 600 }), true);
      assert.deepEqual(calls.map((c) => c[0] === "command" ? `command:${c[1]}` : c[0]), ["relaunchTarget", "closeDesktopApp", "command:quit", "runTask", "openPanel", "ensureSupervisor", "openDesktopApp"]);
      assert.deepEqual(calls.at(-1)[1], ["--liver-via-task"]);
    });
  }
});

test("окно не закрылось — без задачи: перезапуск как обычно, окно без метки (права — со следующего запуска)", async () => {
  await withHome(async ({ env, root }) => {
    const { calls, deps } = viaTaskDeps({ readyFile: join(root, "r.json"), left: [42] });
    assert.equal(await runRestart({ env, argv: ["node", "restart.mjs"], deps, log: () => {} }), true);
    assert.ok(!calls.some((c) => c[0] === "runTask"), "задача не запущена");
    assert.deepEqual(calls.at(-1), ["openDesktopApp", []]);
  });
});

test("права не меняются или --no-browser — задача не трогается, окно открывается как обычно", async () => {
  await withHome(async ({ env, root }) => {
    const same = viaTaskDeps({ readyFile: join(root, "a.json"), target: null });
    assert.equal(await runRestart({ env, argv: ["node", "restart.mjs"], deps: same.deps, log: () => {} }), true);
    assert.deepEqual(same.calls.map((c) => c[0] === "command" ? `command:${c[1]}` : c[0]), ["relaunchTarget", "openPanel", "command:quit", "ensureSupervisor", "openDesktopApp"]);
    assert.deepEqual(same.calls.at(-1)[1], []);
    const quiet = viaTaskDeps({ readyFile: join(root, "b.json") });
    assert.equal(await runRestart({ env, argv: ["node", "restart.mjs", "--no-browser"], deps: quiet.deps, log: () => {} }), true);
    assert.ok(!quiet.calls.some((c) => ["relaunchTarget", "runTask", "closeDesktopApp"].includes(c[0])));
  });
});
