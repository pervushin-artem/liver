// `codex app-server` завершился сам (docs/CODEX.md, «app-server завершился сам»).
//
// Сначала — план подъёма (codex-bridge/app-server-restart.mjs) по отдельности. Потом — мост
// целиком в общем режиме: настоящий bridge.mjs, поддельный Telegram (fixtures/fake-bot-api.mjs)
// и поддельный app-server (fixtures/fake-codex-app-server.mjs) — выход посреди хода, выход при
// каждом подъёме, выход во время остановки и запрос без ответа. Сроки короткие — переменными
// AGENT_CONSOLE_APPSERVER_RESTART_MS и AGENT_CONSOLE_APPSERVER_TIMEOUT_MS.
import "./fixtures/clean-agent-env.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { REQUEST_TIMEOUT_MS, RESTART_DELAYS_MS, RESTART_WINDOW_MAX, STUCK_AFTER_TIMEOUTS, createRestartPlan, isSlowAnswer, parseRequestTimeout, parseRestartDelays, timeoutVerdict } from "../codex-bridge/app-server-restart.mjs";
import { withoutCutMessage } from "../codex-bridge/thread-carryover.mjs";
import { bridgeFile, bridgeSource } from "./helpers/bridge-source.mjs";
import { translator } from "../console-core/i18n.mjs";
import { startFakeBotApi } from "./fixtures/fake-bot-api.mjs";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const BRIDGE = join(ROOT, "codex-bridge", "bridge.mjs");
const TELEGRAM_REDIRECT = pathToFileURL(join(ROOT, "tests", "fixtures", "telegram-redirect.mjs")).href;
const CODEX_REDIRECT = pathToFileURL(join(ROOT, "tests", "fixtures", "codex-redirect.mjs")).href;
const TOKEN = "123456:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const OWNER = "111";
const GUEST = "222";
const GUEST2 = "333";
const ME = "agent_one_bot";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, { timeoutMs = 30_000, what = "условие" } = {}) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > end) throw new Error(`не дождались: ${typeof what === "function" ? what() : what}`);
    await sleep(50);
  }
}

// --- план подъёма --------------------------------------------------------------------------------

test("план подъёма: паузы по порядку, после последней — отказ и одна весть владельцу; долгая работа — счёт с начала; новое сообщение — ещё круг без второй вести", () => {
  // Окно равно пределу устойчивой работы: проработал его — и сбой новый, и весть снова.
  const plan = createRestartPlan({ delays: [10, 20, 30], stableMs: 1000, windowMs: 1000 });
  assert.deepEqual(plan.exited(5), { delay: 10 });
  assert.deepEqual(plan.failed(), { delay: 20 });
  assert.deepEqual(plan.exited(999), { delay: 30 }, "снова вышел, не проработав предела, — та же неудача");
  assert.deepEqual(plan.failed(), { giveUp: true, notify: true });
  assert.deepEqual(plan.failed(), { giveUp: true, notify: false }, "весть — один раз");
  assert.deepEqual(plan.rearm(), { delay: 10 }, "сообщение человека — новый круг");
  assert.deepEqual(plan.failed(), { delay: 20 });
  assert.deepEqual(plan.failed(), { delay: 30 });
  assert.deepEqual(plan.failed(), { giveUp: true, notify: false }, "тот же сбой — владельцу второй раз не пишем");
  assert.deepEqual(plan.exited(1000), { delay: 10 }, "проработал предел — сбой новый");
  plan.failed(); plan.failed();
  assert.deepEqual(plan.failed(), { giveUp: true, notify: true }, "о новом сбое — снова весть");
});

test("план подъёма: снятый как зависший — неудача, сколько бы ни проработал", () => {
  const plan = createRestartPlan({ delays: [10, 20], stableMs: 1000, windowMs: 60_000 });
  let now = 0;
  assert.deepEqual(plan.exited(5000, { hung: true, now: now += 5000 }), { delay: 10 });
  assert.deepEqual(plan.exited(5000, { hung: true, now: now += 5000 }), { delay: 20 }, "счёт не начат заново");
  assert.deepEqual(plan.exited(5000, { hung: true, now: now += 5000 }), { giveUp: true, notify: true });
  // Негатив-контроль: тот же срок без зависания — сбой новый.
  const fresh = createRestartPlan({ delays: [10, 20], stableMs: 1000, windowMs: 60_000 });
  assert.deepEqual(fresh.exited(5000, { now: 1 }), { delay: 10 });
  assert.deepEqual(fresh.exited(5000, { now: 2 }), { delay: 10 });
});

test("план подъёма: падает чуть реже предела — окно выходов: отказ и одна весть; новое сообщение — ещё круг без второй вести; старые выходы окно покидают", () => {
  const stableMs = 1000, windowMs = 60_000;
  const plan = createRestartPlan({ delays: [10, 20, 30], stableMs, windowMs });
  let now = 0;
  for (let i = 1; i < RESTART_WINDOW_MAX; i++) assert.deepEqual(plan.exited(stableMs + 1, { now: now += stableMs + 1 }), { delay: 10 }, `выход ${i}: каждый — «новый» сбой`);
  assert.deepEqual(plan.exited(stableMs + 1, { now: now += stableMs + 1 }), { giveUp: true, notify: true }, `${RESTART_WINDOW_MAX} выходов в окне — отказ`);
  assert.deepEqual(plan.rearm(), { delay: 10 }, "человек написал — ещё круг");
  for (let i = 1; i < RESTART_WINDOW_MAX; i++) plan.exited(stableMs + 1, { now: now += stableMs + 1 });
  assert.deepEqual(plan.exited(stableMs + 1, { now: now += stableMs + 1 }), { giveUp: true, notify: false }, "тот же сбой — второй вести нет");
  // Проработал целое окно — сбой новый, о нём снова весть.
  plan.rearm();
  assert.deepEqual(plan.exited(windowMs, { now: now += windowMs }), { delay: 10 });
  for (let i = 2; i < RESTART_WINDOW_MAX; i++) plan.exited(stableMs + 1, { now: now += stableMs + 1 });
  assert.deepEqual(plan.exited(stableMs + 1, { now: now += stableMs + 1 }), { giveUp: true, notify: true });
  // Редкие выходы (реже окна) окно не копят.
  const rare = createRestartPlan({ delays: [10], stableMs, windowMs });
  for (let i = 0; i < RESTART_WINDOW_MAX * 2; i++) assert.deepEqual(rare.exited(stableMs + 1, { now: i * windowMs }), { delay: 10 });
});

test("запрос без ответа: процесс снимается, только когда это явно зависание", () => {
  assert.equal(timeoutVerdict({ method: "turn/start", timeoutsInRow: 1, liveTurns: 0 }), "kill", "ходов нет — ответить мешать нечему");
  assert.equal(timeoutVerdict({ method: "turn/start", timeoutsInRow: 1, liveTurns: 2 }), "reject", "идут ходы — отказ только запросу");
  assert.equal(timeoutVerdict({ method: "turn/steer", timeoutsInRow: STUCK_AFTER_TIMEOUTS, liveTurns: 2 }), "kill", "подряд без ответа — завис");
  assert.ok(isSlowAnswer("turn/interrupt") && !isSlowAnswer("turn/start"));
  for (const liveTurns of [0, 3]) assert.equal(timeoutVerdict({ method: "turn/interrupt", timeoutsInRow: 99, liveTurns }), "reject", "turn/interrupt Codex вправе подтвердить поздно");
});

test("перенос переписки: последнее сообщение человека без ответа убирается, ответ агента — нет", () => {
  const user = { role: "user", text: "вопрос" }, agent = { role: "agent", text: "ответ" };
  assert.deepEqual(withoutCutMessage([user, agent, user]), [user, agent]);
  assert.deepEqual(withoutCutMessage([user, agent]), [user, agent]);
  assert.deepEqual(withoutCutMessage([]), []);
});

test("мост по исходнику: app-server виден ходам только поднятым целиком, подъёмы — по одному", () => {
  // Присвоение живого app-server — одно на весь мост, в publishBackend, после markReady; остальные — null.
  const sets = [...bridgeSource.matchAll(/\bappServer = ([^;]+);/g)].map((m) => m[1]);
  assert.deepEqual(sets.filter((value) => value !== "null"), ["client"], `присвоения: ${sets.join(", ")}`);
  const src = bridgeFile("app-server-lifecycle.mjs");
  assert.match(src, /function publishBackend\(client\) \{\s*client\.markReady\(\);\s*runtime\.appServer = client;\s*\}/);
  // Тело функции фабрики — до закрывающей скобки на её отступе (функции модуля — внутри createAppServerLifecycle).
  const body = (name) => { const from = src.indexOf(name); assert.ok(from >= 0, name); return src.slice(from, from + src.slice(from).search(/\n  \}\n/)); };
  for (const name of ["async function ensureLocalBackendNow", "function startCodexBackend"]) {
    const fn = body(name);
    const at = (needle) => fn.indexOf(needle);
    assert.ok(at("await client.start()") >= 0 && at("await checkIsolationOrStop(client)") > at("await client.start()"), `${name}: изоляция — на запущенном`);
    assert.ok(at("publishBackend(client)") > at("await checkIsolationOrStop(client)"), `${name}: виден — только после проверки изоляции`);
    // Внутри try: вышедший до markReady не остаётся видимым, процесс снимается.
    assert.ok(at("publishBackend(client)") < fn.lastIndexOf("} catch (error) {"), `${name}: markReady внутри try`);
  }
  assert.match(body("async function ensureLocalBackendNow"), /await initializeCodexThread\(slot, clientRequest\(client\)\)/, "поток общего режима — запросами поднимающегося");
  assert.match(body("function ensureLocalBackend()"), /return exclusiveBackend\(ensureLocalBackendNow\);/);
  assert.match(body("function startCodexBackend"), /return exclusiveBackend\(/);
  assert.match(body("async function checkIsolationOrStop"), /client\.request\(method, params\)/);
  assert.doesNotMatch(body("async function checkIsolationOrStop"), /\b(rpc|appServer)\b/, "проверка изоляции — только запросами проверяемого");
});

test("сроки из переменных: испорченное — умолчание", () => {
  assert.deepEqual(parseRestartDelays(""), [...RESTART_DELAYS_MS]);
  assert.deepEqual(parseRestartDelays(" 100, 200 "), [100, 200]);
  for (const bad of ["x", "100,-1", "1.5", "100,,200", String(11 * 60_000)]) assert.deepEqual(parseRestartDelays(bad), [...RESTART_DELAYS_MS], bad);
  assert.equal(parseRequestTimeout(""), REQUEST_TIMEOUT_MS);
  assert.equal(parseRequestTimeout("1500"), 1500);
  for (const bad of ["50", "abc", "2.5", String(2 * 3_600_000)]) assert.equal(parseRequestTimeout(bad), REQUEST_TIMEOUT_MS, bad);
});

// --- мост целиком ------------------------------------------------------------------------------

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), "codex-restart-"));
  const s = { root, home: join(root, "home"), agentDir: join(root, "agent"), stateDir: join(root, "agent", "state"), work: join(root, "work"), log: join(root, "codex.jsonl") };
  // Уборка — после остановки моста: app-server держит рабочую папку своей текущей.
  t.after(async () => { await s.stop?.(); rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); });
  for (const dir of [s.home, s.stateDir, s.work, join(s.home, "security")]) mkdirSync(dir, { recursive: true });
  // Владелец — из 2FA: ему мост пишет сам.
  writeFileSync(join(s.home, "security", "totp.json"), JSON.stringify({ secret: "JBSWY3DPEHPK3PXP", ownerUserId: OWNER }));
  s.accessFile = join(s.agentDir, "access.json");
  writeFileSync(s.accessFile, JSON.stringify({ dmPolicy: "allowlist", allowFrom: [OWNER, GUEST, GUEST2], groups: {} }));
  utimesSync(s.accessFile, new Date(), new Date(Date.now() + 1000));
  return s;
}

function startBridge(s, bot, script, { restartMs = "", timeoutMs = "", mode = "shared" } = {}) {
  const scriptFile = join(s.root, "script.json");
  writeFileSync(scriptFile, JSON.stringify(script));
  const env = {
    ...process.env, USERPROFILE: s.root, HOME: s.root, AGENT_CONSOLE_HOME: s.home,
    TELEGRAM_BOT_TOKEN: TOKEN, FAKE_TELEGRAM_URL: bot.url, CODEX_CLI_PATH: "fake-codex", FAKE_CODEX_SCRIPT: scriptFile, FAKE_CODEX_LOG: s.log,
    CODEX_TELEGRAM_ENGINE: "codex", CODEX_TELEGRAM_STATE_DIR: s.stateDir, CODEX_TELEGRAM_WORKSPACE: s.work,
    CODEX_TELEGRAM_ACCESS_FILE: s.accessFile, CODEX_TELEGRAM_AGENT_NAME: "Помощник", CODEX_AGENT_OWNER: "cx", AGENT_CONSOLE_AGENT_ID: "cx",
    CODEX_TELEGRAM_CHAT_ROUTING: JSON.stringify({ mode, maxLiveChats: 3, idleMinutes: 10 }),
    AGENT_CONSOLE_APPSERVER_RESTART_MS: restartMs, AGENT_CONSOLE_APPSERVER_TIMEOUT_MS: timeoutMs,
  };
  const child = spawn(process.execPath, ["--import", TELEGRAM_REDIRECT, "--import", CODEX_REDIRECT, BRIDGE], { cwd: s.work, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  let output = "";
  child.stdout.on("data", (d) => { output += d; });
  child.stderr.on("data", (d) => { output += d; });
  const exited = new Promise((r) => child.once("exit", r));
  const stop = async () => {
    if (child.exitCode === null) {
      writeFileSync(join(s.stateDir, "stop.request"), "interrupt");
      const done = await Promise.race([exited.then(() => true), sleep(15_000).then(() => false)]);
      if (!done) { child.kill(); await exited; }
    }
  };
  s.stop = async () => { await stop(); await bot.close(); };
  return { child, exited, output: () => output };
}

const readLog = (s) => (existsSync(s.log) ? readFileSync(s.log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const requests = (s, method) => readLog(s).filter((e) => e.request === method).map((e) => e.params);
const turnText = (params) => params.input.filter((i) => i.type === "text").map((i) => i.text).join("\n");
const turnsWith = (s, marker) => requests(s, "turn/start").filter((p) => turnText(p).includes(marker)).length;
const appServers = (s) => requests(s, "initialize").length;
const textsTo = (bot, chat) => bot.sent("sendMessage").filter((b) => String(b.chat_id) === String(chat)).map((b) => String(b.text ?? ""));
const bridgeState = (s) => JSON.parse(readFileSync(join(s.stateDir, "state.json"), "utf8"));
// Запись потока лички владельца: в общем режиме — верхние поля state.json, в «сессии на чат» — thread.json чата.
const ownerRecord = (s, mode) => (mode === "per-chat" ? JSON.parse(readFileSync(join(s.stateDir, "chats", `dm-${OWNER}`, "thread.json"), "utf8")) : bridgeState(s));
// Тексты моста — на языке панели: сверка по обоим словарям, без привязки к языку машины.
const says = (text, key) => ["ru", "en"].some((lang) => text.includes(translator(lang)(key)));
const count = (texts, key) => texts.filter((text) => says(text, key)).length;
let nextMessage = 100;
const dm = (bot, from, text) => bot.push({ message: { message_id: ++nextMessage, date: Math.floor(Date.now() / 1000), chat: { id: Number(from), type: "private" }, from: { id: Number(from), username: `u${from}`, first_name: `U${from}` }, text } });
async function up(s, bridge) {
  await until(() => existsSync(join(s.stateDir, "bridge.pid")) || bridge.child.exitCode !== null, { what: "мост поднялся" });
  assert.equal(bridge.child.exitCode, null, bridge.output());
}

for (const mode of ["shared", "per-chat"]) {
  test(`мост (${mode}): app-server вышел посреди хода — человеку «оборвано», он поднят заново, пришедшее за это время сообщение отвечено один раз, разговор тот же`,
    { timeout: 120_000 }, async (t) => {
      const s = setup(t);
      const script = [
        { match: "ПРИВЕТ", steps: [{ final: { message: "привет" } }] },
        { match: "ВЫХОД", steps: [{ exit: 1 }] },
        { match: "ПОТОМ", steps: [{ final: { message: "потом" } }] },
      ];
      const bot = await startFakeBotApi({ username: ME });
      // Первая пауза длинная: следующее сообщение приходит, пока app-server ещё не поднят.
      const bridge = startBridge(s, bot, script, { restartMs: "3000,3000,3000", mode });
      await up(s, bridge);
      dm(bot, OWNER, "ПРИВЕТ");
      await until(() => textsTo(bot, OWNER).includes("привет"), { what: () => `первый ответ\n${bridge.output()}` });
      const thread = ownerRecord(s, mode).threadId;
      assert.ok(thread, "поток лички владельца");

      dm(bot, OWNER, "ВЫХОД");
      await until(() => count(textsTo(bot, OWNER), "codex.appserver.stopped") === 1, { what: () => `ход оборван\n${bridge.output()}` });
      dm(bot, OWNER, "ПОТОМ после сбоя");
      await until(() => textsTo(bot, OWNER).includes("потом"), { what: () => `ответ после подъёма\n${bridge.output()}` });
      assert.match(bridge.output(), /ждёт своего хода/, "сообщение ждало подъёма в очереди");
      assert.equal(appServers(s), 2, "app-server поднят заново один раз");
      assert.equal(turnsWith(s, "ПОТОМ после сбоя"), 1, "сообщение передано агенту ровно один раз");
      assert.equal(textsTo(bot, OWNER).filter((text) => text === "потом").length, 1, "ответ — один");
      assert.equal(count(textsTo(bot, OWNER), "codex.appserver.down"), 0, "не отказ, а ответ");

      // Разговор тот же: оборванный поток продолжен веткой до последнего целого хода, нового нет.
      assert.equal(requests(s, "thread/start").length, 1, "новый разговор не начат");
      const forks = requests(s, "thread/fork");
      assert.equal(forks.length, 1, `ветка оборванного потока: ${JSON.stringify(forks)}`);
      assert.equal(forks[0].threadId, thread, "ветка — того же потока");
      assert.equal(ownerRecord(s, mode).previousThreadId, thread);
      assert.equal(count(textsTo(bot, OWNER), "codex.appserver.stopped"), 1, "весть об обрыве — одна");
      assert.equal(bridge.child.exitCode, null, "мост жив");
    });
}

test("мост: app-server завершился снова посреди продолжения потока — запись потока цела, после подъёма ветка того же потока, сообщение отвечено один раз",
  { timeout: 120_000 }, async (t) => {
    const s = setup(t);
    const forkCrash = join(s.root, "fork-crash");
    const script = [
      { exitOnFork: forkCrash },
      { match: "ПРИВЕТ", steps: [{ final: { message: "привет" } }] },
      { match: "ВЫХОД", steps: [{ exit: 1 }] },
      { match: "ПОТОМ", steps: [{ final: { message: "потом" } }] },
    ];
    const bot = await startFakeBotApi({ username: ME });
    const bridge = startBridge(s, bot, script, { restartMs: "200,200,200" });
    await up(s, bridge);
    dm(bot, OWNER, "ПРИВЕТ");
    await until(() => textsTo(bot, OWNER).includes("привет"), { what: () => `первый ответ\n${bridge.output()}` });
    const thread = bridgeState(s).threadId;
    dm(bot, OWNER, "ВЫХОД");
    await until(() => count(textsTo(bot, OWNER), "codex.appserver.stopped") === 1 && appServers(s) === 2, { what: () => `поднят после обрыва\n${bridge.output()}` });
    // Следующее сообщение продолжает поток веткой — и app-server завершается на ней.
    writeFileSync(forkCrash, "");
    dm(bot, OWNER, "ПОТОМ после двух сбоев");
    await until(() => textsTo(bot, OWNER).includes("потом"), { what: () => `ответ\n${bridge.output()}` });
    const forks = requests(s, "thread/fork");
    assert.equal(forks.length, 2, "ветка — дважды: оборванная и после подъёма");
    assert.ok(forks.every((fork) => fork.threadId === thread), `обе — от того же потока: ${JSON.stringify(forks)}`);
    assert.equal(requests(s, "thread/start").length, 1, "новый разговор не начат");
    assert.equal(turnsWith(s, "ПОТОМ после двух сбоев"), 1, "сообщение передано один раз");
    assert.equal(textsTo(bot, OWNER).filter((text) => text === "потом").length, 1);
    assert.equal(appServers(s), 3);
  });

test("мост: app-server выходит при каждом подъёме — попыток ровно по плану и одна весть владельцу; новое сообщение — ещё круг и понятный отказ; после починки — ответ",
  { timeout: 120_000 }, async (t) => {
    const s = setup(t);
    const crash = join(s.root, "crash");
    const script = [
      { exitOnStart: crash },
      { match: "ПРИВЕТ", steps: [{ final: { message: "привет" } }] },
      { match: "ВЫХОД", steps: [{ exit: 1 }] },
      { match: "ПОТОМ", steps: [{ final: { message: "потом" } }] },
    ];
    const bot = await startFakeBotApi({ username: ME });
    const bridge = startBridge(s, bot, script, { restartMs: "200,200,200" });
    await up(s, bridge);
    assert.equal(appServers(s), 1);
    dm(bot, OWNER, "ПРИВЕТ");
    await until(() => textsTo(bot, OWNER).includes("привет"), { what: () => `первый ответ\n${bridge.output()}` });

    // 1. Сбой: три попытки, каждая — снова выход; затем одна весть владельцу, попыток больше нет.
    writeFileSync(crash, "");
    dm(bot, OWNER, "ВЫХОД");
    await until(() => count(textsTo(bot, OWNER), "codex.appserver.failed_owner") === 1, { what: () => `весть владельцу\n${bridge.output()}` });
    assert.equal(appServers(s), 1 + 3, "попыток — ровно три");

    // 2. Человек пишет снова: ещё три попытки, сообщение ждёт их и получает понятный отказ; второй
    // вести владельцу нет.
    dm(bot, OWNER, "ПОТОМ раз");
    await until(() => count(textsTo(bot, OWNER), "codex.appserver.failed") === 1, { what: () => `отказ на сообщение\n${bridge.output()}` });
    assert.equal(appServers(s), 1 + 3 + 3, "ещё один круг — ровно три попытки");
    assert.equal(count(textsTo(bot, OWNER), "codex.appserver.failed_owner"), 1, "весть владельцу — одна за сбой");
    assert.equal(turnsWith(s, "ПОТОМ раз"), 0, "мёртвому app-server сообщение не передавалось");

    // 3. Починили: следующее сообщение поднимает app-server и получает ответ.
    unlinkSync(crash);
    dm(bot, OWNER, "ПОТОМ два");
    await until(() => textsTo(bot, OWNER).includes("потом"), { what: () => `ответ после починки\n${bridge.output()}` });
    assert.equal(appServers(s), 1 + 3 + 3 + 1);
    assert.equal(requests(s, "thread/start").length, 1, "новый разговор не начат");
    assert.equal(bridge.child.exitCode, null, "мост жив");
  });

test("мост: app-server вышел во время сна — заново не поднимается, ход снят с вестью, мост завершается сам",
  { timeout: 120_000 }, async (t) => {
    const s = setup(t);
    const release = join(s.root, "release");
    const script = [{ match: "ДОЛГО", steps: [{ waitFile: release }, { exit: 1 }] }];
    const bot = await startFakeBotApi({ username: ME });
    const bridge = startBridge(s, bot, script, { restartMs: "100,100,100" });
    await up(s, bridge);
    dm(bot, OWNER, "ДОЛГО");
    await until(() => readLog(s).some((e) => e.turnStart), { what: () => `ход идёт\n${bridge.output()}` });
    // Сон: мост ждёт принятый ход, а app-server в это время завершается.
    writeFileSync(join(s.stateDir, "stop.request"), "drain");
    await until(() => /Жду естественного завершения/.test(bridge.output()), { what: () => `мост ждёт ход\n${bridge.output()}` });
    writeFileSync(release, "");
    const code = await Promise.race([bridge.exited, sleep(30_000).then(() => "висит")]);
    assert.equal(code, 0, `мост завершился сам\n${bridge.output()}`);
    assert.equal(appServers(s), 1, "во время остановки app-server заново не поднимался");
    assert.match(bridge.output(), /идёт остановка моста — заново не поднимается/);
    assert.equal(count(textsTo(bot, OWNER), "codex.appserver.stopped"), 1, "владельцу — что ход оборван, до выхода моста");
  });

test("мост: app-server не ответил на запрос — отказ словами через предел ожидания, зависший процесс снят и поднят заново, разговор тот же",
  { timeout: 120_000 }, async (t) => {
    const s = setup(t);
    const script = [
      { match: "ЗАВИСНИ", hangTurnStart: true },
      { match: "ПРИВЕТ", steps: [{ final: { message: "привет" } }] },
      { match: "ПОТОМ", steps: [{ final: { message: "потом" } }] },
    ];
    const bot = await startFakeBotApi({ username: ME });
    const bridge = startBridge(s, bot, script, { timeoutMs: "1000", restartMs: "200,200,200" });
    await up(s, bridge);
    dm(bot, OWNER, "ПРИВЕТ");
    await until(() => textsTo(bot, OWNER).includes("привет"), { what: () => `первый ответ\n${bridge.output()}` });
    const thread = bridgeState(s).threadId;
    const sent = Date.now();
    dm(bot, OWNER, "ЗАВИСНИ");
    await until(() => count(textsTo(bot, OWNER), "codex.appserver.timeout") === 1, { what: () => `отказ по пределу\n${bridge.output()}` });
    assert.ok(Date.now() - sent >= 1000, "отказ — не раньше предела");
    assert.match(bridge.output(), /turn\/start: нет ответа/);
    await until(() => appServers(s) === 2, { what: () => `зависший снят и поднят заново\n${bridge.output()}` });
    dm(bot, OWNER, "ПОТОМ");
    await until(() => textsTo(bot, OWNER).includes("потом"), { what: () => `следующий ход\n${bridge.output()}` });
    assert.equal(count(textsTo(bot, OWNER), "codex.appserver.stopped"), 0, "весть — одна: «не ответил вовремя»");
    // Ход мог начаться в зависшем процессе: поток — веткой до последнего целого хода, не новый.
    assert.equal(requests(s, "thread/start").length, 1, "новый разговор не начат");
    assert.deepEqual(requests(s, "thread/fork").map((fork) => fork.threadId), [thread]);
  });

test("мост (per-chat): запрос без ответа при идущем ходе другого чата — отказ только ему, ход соседа идёт дальше; два подряд без ответа — процесс снят",
  { timeout: 120_000 }, async (t) => {
    const s = setup(t);
    const release = join(s.root, "release");
    const release2 = join(s.root, "release2");
    const hangAll = join(s.root, "hang-all");
    const script = [
      { hangAll },
      { match: "ЗАВИСНИ", hangTurnStart: true },
      { match: "ДОЛГО2", steps: [{ waitFile: release2 }, { final: { message: "долго2" } }] },
      { match: "ДОЛГО", steps: [{ waitFile: release }, { final: { message: "долго" } }] },
      { match: "ПОТОМ", steps: [{ final: { message: "потом" } }] },
    ];
    const bot = await startFakeBotApi({ username: ME });
    const bridge = startBridge(s, bot, script, { timeoutMs: "2500", restartMs: "200,200,200", mode: "per-chat" });
    await up(s, bridge);
    const live = () => readLog(s).filter((e) => e.turnStart).length;

    // 1. Ход гостя идёт; запрос владельца без ответа — отказ ему, процесс не тронут, ход гостя
    // кончается ответом.
    dm(bot, GUEST, "ДОЛГО");
    await until(() => live() === 1, { what: () => `ход гостя идёт\n${bridge.output()}` });
    dm(bot, OWNER, "ЗАВИСНИ раз");
    await until(() => count(textsTo(bot, OWNER), "codex.appserver.timeout") === 1, { what: () => `отказ по пределу\n${bridge.output()}` });
    assert.equal(appServers(s), 1, "процесс не снят: ход соседа идёт");
    writeFileSync(release, "");
    await until(() => textsTo(bot, GUEST).includes("долго"), { what: () => `ход гостя закончился ответом\n${bridge.output()}` });
    assert.equal(count(textsTo(bot, GUEST), "codex.appserver.stopped"), 0, "ход гостя не оборван");
    // Ход, который мог начаться без ответа, без хозяина: следующий ход владельца — веткой потока.
    dm(bot, OWNER, "ПОТОМ");
    await until(() => textsTo(bot, OWNER).includes("потом"), { what: () => `следующий ход владельца\n${bridge.output()}` });
    assert.equal(appServers(s), 1);
    const threadOf = (marker) => requests(s, "turn/start").find((p) => turnText(p).includes(marker))?.threadId;
    assert.notEqual(threadOf("ПОТОМ"), threadOf("ЗАВИСНИ раз"), "поток без ответа на turn/start не продолжен как есть");

    // 2. Снова ход гостя, а app-server перестал отвечать на всё: запрос владельца без ответа —
    // отказ; следующий запрос без единого ответа между ними — второй подряд: процесс завис, снят
    // и поднят заново, ход гостя оборван.
    dm(bot, GUEST, "ДОЛГО2");
    // Ходы до него: гостя и «ПОТОМ» владельца.
    await until(() => live() === 3, { what: () => `второй ход гостя идёт\n${bridge.output()}` });
    writeFileSync(hangAll, "");
    dm(bot, OWNER, "ЗАВИСНИ два");
    await until(() => count(textsTo(bot, OWNER), "codex.appserver.timeout") === 2, { what: () => `второй отказ\n${bridge.output()}` });
    assert.equal(appServers(s), 1, "один запрос без ответа при идущем ходе — ещё не зависание");
    unlinkSync(hangAll); // этот процесс завис насовсем, а поднятый заново — отвечает
    dm(bot, GUEST2, "ЗАВИСНИ три");
    await until(() => appServers(s) === 2, { what: () => `зависший снят и поднят\n${bridge.output()}` });
    await until(() => count(textsTo(bot, GUEST), "codex.appserver.stopped") === 1, { what: () => `гостю — «оборвано»\n${bridge.output()}` });
    assert.equal(bridge.child.exitCode, null, "мост жив");
  });

test("мост (per-chat): app-server завершился посреди начала нового потока вместо прежнего — запись потока цела, после подъёма переписка прежнего перенесена",
  { timeout: 120_000 }, async (t) => {
    const s = setup(t);
    const bot = await startFakeBotApi({ username: ME });
    // Первый запуск: разговор лички владельца.
    // Ход без паузы: turn/completed приходит тем же куском, что ответ на turn/start, — запись всё
    // равно «ход завершён» (а не оборван: иначе второй запуск продолжил бы поток веткой).
    const first = startBridge(s, bot, [{ match: "ПРИВЕТ", steps: [{ final: { message: "привет" } }] }], { mode: "per-chat" });
    await up(s, first);
    dm(bot, OWNER, "ПРИВЕТ");
    await until(() => textsTo(bot, OWNER).includes("привет"), { what: () => `первый ответ\n${first.output()}` });
    // Ход записан завершённым (иначе второй запуск продолжил бы поток веткой, а не thread/resume).
    await until(() => ownerRecord(s, "per-chat").lastCompletedTurnId && !ownerRecord(s, "per-chat").activeTurnId, { what: () => `ход записан\n${first.output()}` });
    const thread = ownerRecord(s, "per-chat").threadId;
    assert.ok(thread);
    writeFileSync(join(s.stateDir, "stop.request"), "drain");
    await Promise.race([first.exited, sleep(15_000)]);
    assert.notEqual(first.child.exitCode, null, "первый мост завершился");
    assert.ok(!existsSync(join(s.stateDir, "bridge.pid")), "свой pid мост убрал сам");

    // Второй запуск: прежний поток не продолжить, а на новом потоке app-server завершается.
    const crash = join(s.root, "thread-start-crash");
    writeFileSync(crash, "");
    const script = [
      { failResume: true },
      { exitOnThreadStart: crash },
      { threadTurns: { [thread]: [{ items: [{ type: "userMessage", content: [{ type: "text", text: "СТАРЫЙ вопрос" }] }, { type: "agentMessage", text: JSON.stringify({ message: "СТАРЫЙ ответ", files: [] }) }] }] } },
      { match: "ПОТОМ", steps: [{ final: { message: "потом" } }] },
    ];
    const bridge = startBridge(s, bot, script, { restartMs: "200,200,200", mode: "per-chat" });
    await up(s, bridge);
    dm(bot, OWNER, "ПОТОМ после сбоя");
    await until(() => textsTo(bot, OWNER).includes("потом"), { what: () => `ответ после подъёма\n${bridge.output()}` });
    assert.equal(appServers(s), 3, `второй запуск: app-server завершился и поднят заново\n${bridge.output()}`);
    const turn = requests(s, "turn/start").find((p) => turnText(p).includes("ПОТОМ после сбоя"));
    assert.ok(turn && turnText(turn).includes("СТАРЫЙ ответ"), `переписка прежнего потока перенесена: ${turn && turnText(turn)}`);
    assert.equal(turnsWith(s, "ПОТОМ после сбоя"), 1, "сообщение передано один раз");
    assert.equal(ownerRecord(s, "per-chat").previousThreadId, thread, "прежний поток — прежним");
    assert.notEqual(ownerRecord(s, "per-chat").threadId, thread);
  });

test("мост: самый первый ход оборвался, не получив номера, — сообщение уходит из очереди один раз, без копии в переносе переписки",
  { timeout: 120_000 }, async (t) => {
    const s = setup(t);
    const crash = join(s.root, "turn-start-crash");
    // Поток общего режима — первый (thread/start при запуске моста), в нём — только этот вопрос.
    const thread = "00000000-0000-4000-8000-000000000001";
    const script = [
      { exitOnTurnStart: crash },
      { threadTurns: { [thread]: [{ items: [{ type: "userMessage", content: [{ type: "text", text: "ПЕРВЫЙ вопрос" }] }] }] } },
      { match: "ПЕРВЫЙ", steps: [{ final: { message: "первый" } }] },
    ];
    const bot = await startFakeBotApi({ username: ME });
    const bridge = startBridge(s, bot, script, { restartMs: "200,200,200" });
    await up(s, bridge);
    assert.equal(bridgeState(s).threadId, thread);
    writeFileSync(crash, "");
    dm(bot, OWNER, "ПЕРВЫЙ вопрос");
    await until(() => textsTo(bot, OWNER).includes("первый"), { what: () => `ответ после подъёма\n${bridge.output()}` });
    const sent = requests(s, "turn/start").filter((p) => turnText(p).includes("ПЕРВЫЙ вопрос"));
    assert.equal(sent.length, 2, "оборванный и повтор из очереди");
    assert.equal(turnText(sent[1]).split("ПЕРВЫЙ вопрос").length - 1, 1, `в повторе — один раз: ${turnText(sent[1])}`);
    assert.equal(requests(s, "thread/start").length, 2, "ветке не от чего начаться — новый поток с переносом");
  });
