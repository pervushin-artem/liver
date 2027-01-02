// Дело панели, начатое из Telegram (web-panel/liver-job.mjs): что просится у сервера, по чему видно, что
// получилось, и что слышит владелец, когда не получилось; вход в панель без окна (web-panel/panel-session.mjs).
// Решения — на подставных шагах; вход, начало дела и (Linux, macOS) весь перезапуск — настоящими процессами.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { enqueueCommand, readFleetStatus } from "../console-core/agent-status.mjs";
import { tryFileLock } from "../console-core/file-lock.mjs";
import { readNewWindow, translator } from "../console-core/i18n.mjs";
import { liverJobValue, parseLiverJob, readLiverJob } from "../console-core/liver-jobs.mjs";
import { OwnerMessageError } from "../console-core/owner-message.mjs";
import { beginPause, markStopped, writePause } from "../console-core/agent-pause.mjs";
import { clearStopMark } from "../console-core/panel-stop-mark.mjs";
import { serviceText } from "../console-core/service-text.mjs";
import { ensureSupervisor } from "../console-core/supervisor.mjs";
import { newToken } from "../console-core/telegram-command-base.mjs";
import { readDaemon } from "../console-core/timers.mjs";
import { currentVersion, formatVersion } from "../console-core/update.mjs";
import { runLiverJob } from "../web-panel/liver-job.mjs";
import { panelBoot } from "../web-panel/open-panel.mjs";
import { openPanelSession } from "../web-panel/panel-session.mjs";
import { restartLogName } from "../web-panel/restart.mjs";
import { startServer } from "../web-panel/server.mjs";
import { panelSettingsPath } from "../web-panel/settings.mjs";
import { startFakeBotApi } from "./fixtures/fake-bot-api.mjs";
import { cleanPanelOptions } from "./helpers/clean-machine.mjs";
import { pidGone } from "./helpers/cleanup.mjs";
import { until } from "./helpers/codex-bridge.mjs";
import { OWNER, liverWorld } from "./helpers/liver-world.mjs";

const JOB_CLI = fileURLToPath(new URL("../console-core/liver-job-cli.mjs", import.meta.url));
const T = translator("en");
const SECRET = "s".repeat(43);
const jobOf = (kind) => parseLiverJob(liverJobValue(kind, newToken(), "claude:cook"));
const failed = (kind, reason) => T(`liver.job.${kind}.failed`, { reason });
const DETAILS = T("liver.job.details", { file: restartLogName });
const KEPT = T("liver.job.agents_kept");
/** Чужая ошибка: причина и куда смотреть. */
const foreign = (reason) => `${reason}. ${DETAILS}`;

const freePort = () => new Promise((done, fail) => {
  const probe = createServer().once("error", fail).listen(0, "127.0.0.1", () => { const { port } = probe.address(); probe.close(() => done(port)); });
});

/** Подставные шаги: сервер и служба сменяются, когда сервер согласился (кроме stuck); answers — ответы сервера по адресу. */
function fakeSteps({ stuck = [], answers = {}, ...own } = {}) {
  const now = { boot: "a", service: 1, version: "1.0" };
  const asked = [];
  const said = [];
  const replaced = () => { if (!stuck.includes("server")) now.boot = "b"; else now.boot = ""; if (!stuck.includes("service")) now.service = 2; };
  const request = async (method, path, body) => {
    asked.push([method, path, body]);
    const answer = answers[path];
    if (answer instanceof Error) throw answer;
    if (path === "/api/restart" || (path === "/api/update" && answer.restarting)) replaced();
    if (path === "/api/update") now.version = "1.1";
    return answer ?? { restarting: true };
  };
  return { asked, said, steps: {
    session: async () => request, boot: async () => now.boot, fleet: () => ({ running: true, supervisor: { pid: now.service } }), version: () => now.version,
    windowOpen: () => false, windowState: () => "absent", reopen: async () => {}, send: async (agent, text) => { said.push([agent.id, text]); }, ...own,
  } };
}
const FAST = { replaceMs: 300, stepMs: 10, tellMs: 200, tellStepMs: 10 };
const FOUND = { supported: true, available: true, target: "abc" };

/** Сделать дело на подставных шагах: что просили, что сказали, что записано. */
async function run(w, kind, options) {
  const fake = fakeSteps(options);
  const job = jobOf(kind);
  assert.equal(await runLiverJob(job, { env: w.env, ...FAST, steps: fake.steps }), true);
  return { ...fake, job, texts: fake.said.map(([, text]) => text), state: readLiverJob(w.env, job.id) };
}

test("перезапуск: «готово» — только когда сменились и сервер, и служба; окна не было — его и не открывают", async (t) => {
  const w = liverWorld(t);
  const good = await run(w, "restart");
  assert.deepEqual(good.asked, [["POST", "/api/restart", { window: false }]]);
  assert.deepEqual(good.said, [["cook", serviceText(`${T("liver.job.restart.done", { version: "1.0" })} ${KEPT}`, T)]]);
  assert.deepEqual([good.state.state, good.state.ok, good.state.reported], ["done", true, true]);

  const noService = await run(w, "restart", { stuck: ["service"] });
  assert.deepEqual(noService.texts, [serviceText(failed("restart", `${T("liver.job.no_service", { minutes: 0 })} ${DETAILS}`), T)]);
  // Причина — по журналу этого перезапуска, своими словами; прежние ошибки — не про него.
  const line = (at, text) => `${new Date(at).toISOString()} [1] ${text}\n`;
  writeFileSync(join(w.home, restartLogName), line(Date.now() - 60_000, "error: server start: ENOSPC") + line(Date.now() + 60_000, "error: server start: Error: listen EADDRINUSE 127.0.0.1:1 at C:\\Users\\runneradmin\\app\\server.mjs") + line(Date.now() + 60_000, "service: left running"));
  const noServer = await run(w, "restart", { stuck: ["server", "service"] });
  assert.deepEqual(noServer.texts, [serviceText(failed("restart", `${T("liver.job.no_server", { minutes: 0 })} ${T("liver.job.cause", { cause: T("liver.job.cause.port") })} ${DETAILS}`), T)]);
  assert.equal(noServer.state.ok, false);

  const refused = await run(w, "restart", { answers: { "/api/restart": new Error("did not start") } });
  assert.deepEqual(refused.texts, [serviceText(failed("restart", foreign("did not start")), T)]);
});

test("чужая ошибка: в чат — ни пути, ни стека, целиком — в restart.log", async (t) => {
  const w = liverWorld(t);
  const log = () => readFileSync(join(w.home, restartLogName), "utf8");
  for (const [message, reason] of [
    ["EACCES: permission denied, open 'C:\\Users\\runneradmin\\data.json'", T("liver.job.cause.access")],
    ["cannot load C:\\Users\\me two\\x.mjs", T("liver.job.internal")],
    ["broken: /home/runneradmin/app/x.mjs", T("liver.job.internal")],
    ["detected dubious ownership in repository at 'C:/Users/runneradmin/app'", "detected dubious ownership in repository at …"],
    ["first line\n    at start (/home/runneradmin/app/x.mjs:1:1)", "first line"],
  ]) {
    const { texts } = await run(w, "restart", { answers: { "/api/restart": new Error(message) } });
    assert.deepEqual(texts, [serviceText(failed("restart", foreign(reason)), T)]);
    assert.ok(!texts[0].includes("runneradmin"), texts[0]);
    assert.ok(log().includes(message), "в журнале — как есть");
  }
});

test("на паузе о работе агентов не говорят: они стоят и дальше", async (t) => {
  const w = liverWorld(t);
  writePause(markStopped(beginPause(null, []), () => false), w.env);
  const { texts } = await run(w, "restart");
  assert.deepEqual(texts, [serviceText(`${T("liver.job.restart.done", { version: "1.0" })} ${T("liver.job.agents_paused")}`, T)]);
});

test("обновление: нет новой версии, поставлена, не поставлена, поставлена без перезапуска — разными словами", async (t) => {
  const w = liverWorld(t);
  const update = async (answers, options) => run(w, "update", { answers: { "/api/update/check": FOUND, ...answers }, ...options });
  const texts = (text) => [serviceText(text, T)];
  const none = await update({ "/api/update/check": { supported: true, available: false } });
  assert.deepEqual([none.texts, none.asked.length, none.state.ok], [texts(T("liver.job.update.none", { version: "1.0" })), 1, true]);
  const done = await update({ "/api/update": { restarting: true } });
  assert.deepEqual(done.asked.at(-1), ["POST", "/api/update", { target: "abc", window: false }]);
  assert.deepEqual(done.texts, texts(`${T("liver.job.update.done", { from: "1.0", to: "1.1" })} ${KEPT}`));
  assert.deepEqual((await update({ "/api/update/check": { error: "no network" } })).texts, texts(failed("update", foreign("no network"))));
  assert.deepEqual((await update({ "/api/update/check": { supported: false } })).texts, texts(failed("update", T("liver.job.unsupported"))));
  const unreadable = T("liver.job.git_unreadable", { error: "dubious ownership at …" });
  assert.deepEqual((await update({ "/api/update/check": { supported: false, problem: "dubious ownership at '/home/runneradmin/app'" } })).texts, texts(failed("update", `${unreadable} ${DETAILS}`)), "почему git не читается — не теряется");
  assert.deepEqual((await update({ "/api/update": new Error("disk full") })).texts, texts(failed("update", foreign("disk full"))));
  const stuck = (reason) => texts(failed("update", T("liver.job.update.stuck", { version: "1.1", reason })));
  assert.deepEqual((await update({ "/api/update": { restarting: false, restartError: "no helper" } })).texts, stuck(foreign("no helper")));
  assert.deepEqual((await update({ "/api/update": { restarting: true } }, { stuck: ["server"] })).texts, stuck(`${T("liver.job.no_server", { minutes: 0 })} ${DETAILS}`));
});

test("окно: новое — только готовое; выбранное открывается заново, если Liver открыт", async (t) => {
  const w = liverWorld(t);
  const texts = (text) => [serviceText(text, T)];
  assert.deepEqual((await run(w, "winnew")).texts, texts(failed("winnew", T("liver.job.window.not_ready"))));
  assert.equal(readNewWindow(w.env), false);
  assert.deepEqual((await run(w, "winnew", { windowState: () => "ready" })).texts, texts(T("liver.job.window.saved")));
  assert.equal(readNewWindow(w.env), true);
  let reopened = 0;
  w.env.DISPLAY = ":0"; // Linux: экран есть
  assert.deepEqual((await run(w, "winold", { windowOpen: () => true, reopen: async () => { reopened++; } })).texts, texts(T("liver.job.window.reopened")));
  assert.deepEqual([readNewWindow(w.env), reopened], [false, 1]);
});

test("проверка новой версии ничего не меняет и не пишет владельцу", async (t) => {
  const w = liverWorld(t);
  const found = await run(w, "check", { update: async () => ({ supported: true, available: true, latest: "9.9.9" }) });
  assert.deepEqual([found.asked, found.said, found.state.data.update], [[], [], { available: true, latest: "9.9.9" }]);
  const offline = await run(w, "check", { update: async () => { throw new Error("no network"); } });
  assert.deepEqual(offline.state.data.update, { reason: foreign("no network") });
  const broken = await run(w, "check", { update: async () => ({ supported: false, problem: "bad index" }) });
  assert.deepEqual(broken.state.data.update, { reason: `${T("liver.job.git_unreadable", { error: "bad index" })} ${DETAILS}` });
});

test("дело одно за раз, и каждое — один раз: повтор того же номера ничего не делает", async (t) => {
  const w = liverWorld(t);
  const release = tryFileLock(join(w.home, "runtime", "liver-job.lock"), { staleMs: 60_000 });
  const busy = await run(w, "restart");
  assert.deepEqual([busy.asked, busy.texts], [[], [serviceText(failed("restart", T("liver.job.busy")), T)]]);
  release();
  const first = await run(w, "restart");
  const again = fakeSteps();
  assert.equal(await runLiverJob(first.job, { env: w.env, ...FAST, steps: again.steps }), false);
  assert.deepEqual([again.asked, again.said], [[], []]);
});

test("итог владельцу: нет сети — ещё раз; могло дойти — второго нет; отказ — досказывает агент", async (t) => {
  const w = liverWorld(t);
  const failing = (kind, times) => { let n = 0; return { send: async () => { if (++n <= times) throw new OwnerMessageError("x", kind); }, sends: () => n }; };
  for (const [kind, times, sends, reported] of [["network", 2, 3, true], ["flood", 1, 2, true], ["uncertain", 1, 1, true], ["refused", 1, 1, undefined]]) {
    const { send, sends: count } = failing(kind, times);
    const { state } = await run(w, "restart", { send });
    assert.deepEqual([count(), state.reported], [sends, reported], kind);
  }
});

test("вход без окна: те же вход и защита, что у программы; отказ сервера — его словами", async (t) => {
  const w = liverWorld(t);
  const { server, port } = await startServer({ env: w.env, secret: SECRET, ...cleanPanelOptions() });
  w.closing(() => new Promise((done) => { server.close(done); server.closeAllConnections(); }));
  mkdirSync(dirname(panelSettingsPath(w.env)), { recursive: true });
  writeFileSync(panelSettingsPath(w.env), JSON.stringify({ port, secret: SECRET }));
  const request = await openPanelSession({ env: w.env });
  assert.ok(Array.isArray((await request("GET", "/api/state")).agents));
  const found = await request("POST", "/api/update/check", {});
  assert.deepEqual([found.supported, found.available], [true, false], "запрос, который меняет, — с токеном страницы и Origin");
  await assert.rejects(request("POST", "/api/update", { target: "v9.9.9" }), (error) => !/^HTTP/.test(error.message) && error.message.length > 0);
  await assert.rejects(request("GET", "/api/nothing"));
  assert.ok(await panelBoot({ env: w.env }), "метка запуска сервера видна");
  writeFileSync(panelSettingsPath(w.env), JSON.stringify({ port, secret: "x".repeat(43) }));
  await assert.rejects(openPanelSession({ env: w.env }), "с чужим секретом — не войти");
});

test("начало дела супервизором Windows: негодное значение — отказ, годное — отдельный процесс и сообщение владельцу", { timeout: 90_000 }, async (t) => {
  const bot = await startFakeBotApi();
  t.after(() => bot.close());
  const w = liverWorld(t, { apiUrl: bot.url });
  const out = join(w.dir, "answer.json");
  const cli = async (value) => { await promisify(execFile)(process.execPath, [JOB_CLI, value, "--json-out", out], { env: w.env, windowsHide: true }); return JSON.parse(readFileSync(out, "utf8")); };
  assert.equal((await cli("restart:x:claude:cook")).ok, false);
  const job = jobOf("winnew"); // нового окна на чистой машине нет: дело кончается сообщением об этом
  assert.deepEqual(await cli(liverJobValue("winnew", job.id, "claude:cook")), { ok: true, message: T("liver.job.started") });
  const said = await until(() => bot.sent()[0], { what: "сообщение исполнителя" });
  assert.deepEqual([said.chat_id, said.text], [OWNER, serviceText(failed("winnew", T("liver.job.window.not_ready")), T)]);
  const { pid } = await until(() => { const state = readLiverJob(w.env, job.id); return state?.reported && state; }, { what: "отметка «сказано»" });
  assert.ok(pid !== process.pid && await pidGone(pid), "исполнитель — другой процесс и за собой вышел");
});

// Весь путь: служба берёт команду из очереди, сервера нет — его поднимает исполнитель; потом сменяются оба.
// Windows: служба — супервизор PowerShell в своей консоли, здесь его не поднимают.
test("перезапуск целиком: сервер не запущен, окна нет — новые сервер и служба, итог владельцу", { skip: process.platform === "win32" && "служба на Node — Linux и macOS", timeout: 170_000 }, async (t) => {
  const bot = await startFakeBotApi();
  t.after(() => bot.close());
  const w = liverWorld(t, { apiUrl: bot.url });
  const port = await freePort();
  writeFileSync(panelSettingsPath(w.env), JSON.stringify({ port, secret: SECRET }));
  const log = (name) => { try { return readFileSync(join(w.home, name), "utf8"); } catch { return ""; } };
  const service = () => { const fleet = readFleetStatus(w.env); return fleet.running ? fleet.supervisor.pid : 0; };
  const started = [];
  try {
    await ensureSupervisor({ env: w.env });
    started.push(await until(service, { what: () => `служба\n${log("service.log")}` }));
    assert.equal(await panelBoot({ env: w.env }), "", "сервер не запущен");
    enqueueCommand(w.env, { action: "liver", value: liverJobValue("restart", newToken(), "claude:cook") });
    const said = await until(() => bot.sent()[0], { timeoutMs: 140_000, what: () => `итог\n${log("service.log")}\n${log(restartLogName)}` });
    assert.equal(said.text, serviceText(`${T("liver.job.restart.done", { version: formatVersion(currentVersion()) })} ${KEPT}`, T), log(restartLogName));
    assert.ok(await panelBoot({ env: w.env }), "сервер отвечает");
    assert.ok(service() && service() !== started[0], "служба — новым процессом");
  } finally {
    started.push(service(), readDaemon(w.env).pid);
    const request = await openPanelSession({ env: w.env });
    await request("POST", "/api/shutdown", { agents: true });
    for (const pid of started) if (pid) assert.ok(await pidGone(pid), `процесс ${pid} вышел`);
    await until(async () => !await panelBoot({ env: w.env }), { what: "сервер вышел" });
    clearStopMark(port);
  }
});
