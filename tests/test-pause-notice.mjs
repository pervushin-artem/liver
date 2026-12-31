// Сообщения людям о паузе агентов (console-core/pause-notice.mjs, owner-message.mjs): решения —
// на данных, отправка — на поддельный Bot API (127.0.0.1) и временные каталоги. Живое состояние
// и настоящий Telegram не трогаются.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { removeTestDir } from "./helpers/cleanup.mjs";
import { CANNOT_WORK, beginPause, dismissFromResume, endPause, markFailed, markStopped, readPause, resumeStep, writePause } from "../console-core/agent-pause.mjs";
import { AGENT_STATES } from "../console-core/agent-status.mjs";
import { writeCodexToken } from "../console-core/codex-token.mjs";
import { ENGINES, engineOf, guardKindOf } from "../console-core/engines.mjs";
import { writeBotToken } from "../console-core/envfile.mjs";
import { tryFileLock } from "../console-core/file-lock.mjs";
import { beginEnrollment, confirmEnrollment, readProjection, writeApproval } from "../console-core/guard.mjs";
import { availableLanguages, translator, writeLanguage } from "../console-core/i18n.mjs";
import { OwnerMessageError } from "../console-core/owner-message.mjs";
import { operatorChatOf, ownerChatOf } from "../console-core/owner-chat.mjs";
import { stateDirOf } from "../console-core/paths.mjs";
import { NOTICE_LIMIT, announcePause, dueNotices, noticeText, noticesFile, noticesLog, noticesOverdue, runPauseNotices } from "../console-core/pause-notice.mjs";
import { isServiceText } from "../console-core/service-text.mjs";
import { base32Decode, totp } from "../console-core/totp.mjs";

const OWNER = "1001";
const STRANGER = "6666";
const CLI = fileURLToPath(new URL("../console-core/pause-cli.mjs", import.meta.url));
const tokenFor = (id) => `1234567${ENGINES.length}:${id.replace(/[^a-z]/g, "").padEnd(35, "A")}`;
const row = (key, state = "working", extra = {}) => ({ key, kind: key.split(":")[0], id: key.split(":")[1], name: key.split(":")[1], state, alive: true, background: [], chats: [], ...extra });
const dead = () => null;
const after = (date, seconds) => new Date(date.getTime() + seconds * 1000);

/** Поднять всех ждущих в состоянии code: шаг запуска, появились, проработали. */
function resumed(state, code, now, { messaged = true } = {}) {
  let next = resumeStep(state, { now, liveOf: dead }).state;
  next = { ...next, agents: next.agents.map((a) => (a.status === "starting" ? { ...a, messaged: messaged && a.kind !== "secretary" } : a)) };
  next = resumeStep(next, { now: after(now, 1), liveOf: () => ({ state: code, channel: true }) }).state;
  return resumeStep(next, { now: after(now, 12), liveOf: () => ({ state: code, channel: true }) }).state;
}

/** Временный каталог консоли и Bot API, который помнит вызовы; answers(token, n) — ответ на n-й вызов бота или undefined. */
async function sandbox(run) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "liver-pause-notice-")));
  const calls = [];
  const world = { root, calls, answer: () => undefined };
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const [, token, method] = /^\/bot([^/]+)\/(\w+)/.exec(req.url) ?? [];
    const body = JSON.parse(raw || "{}");
    calls.push({ token, method, ...body });
    const custom = world.answer(token, calls.filter((c) => c.token === token).length);
    if (custom === "reset") return req.socket.destroy(); // запрос принят, ответа не будет
    res.writeHead(custom?.error_code ?? 200, { "content-type": "application/json" });
    res.end(JSON.stringify(custom ?? { ok: true, result: { message_id: calls.length, date: 1, chat: { id: Number(body.chat_id) }, text: body.text } }));
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  world.env = {
    ...process.env, AGENT_CONSOLE_HOME: join(root, "home"), AGENT_CONSOLE_CLAUDE_CHANNELS: join(root, "claude"), AGENT_CONSOLE_CODEX_CHANNELS: join(root, "codex"),
    AGENT_CONSOLE_SECRETARY_HOME: join(root, "secretary"), LIVER_DATA_DIR: join(root, "data"), USERPROFILE: root, HOME: root,
    AGENT_CONSOLE_TEST: "1", AGENT_CONSOLE_TELEGRAM_API: `http://127.0.0.1:${server.address().port}`,
  };
  mkdirSync(world.env.AGENT_CONSOLE_HOME, { recursive: true });
  writeLanguage(world.env, "ru");
  world.agents = (list) => {
    writeFileSync(join(world.env.AGENT_CONSOLE_HOME, "config.json"), JSON.stringify({ version: 1, projects: [{ id: "p", name: "P", workDir: join(root, "w") }], agents: list.map((a) => ({ project: "p", purpose: a.id, ...a })) }));
    for (const agent of list) {
      const dir = stateDirOf({ ...agent, project: "p" }, world.env);
      mkdirSync(dir, { recursive: true });
      world.access(agent, [OWNER]);
      if (engineOf(agent.engine).tokenStore === "codex-token") writeCodexToken(dir, tokenFor(agent.id), { env: world.env });
      else writeBotToken(dir, tokenFor(agent.id));
    }
  };
  world.access = (agent, allowFrom) => writeFileSync(join(stateDirOf({ ...agent, project: "p" }, world.env), "access.json"), JSON.stringify({ dmPolicy: "allowlist", allowFrom, groups: { "-100200": { requireMention: true, allowFrom: [] } } }));
  world.secretary = (id, settings) => {
    const dir = join(world.env.AGENT_CONSOLE_SECRETARY_HOME, id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "secretary.json"), JSON.stringify({ token: tokenFor(id), businessOwnerUsername: "served", ...settings }));
  };
  world.log = () => (existsSync(noticesLog(world.env)) ? readFileSync(noticesLog(world.env), "utf8") : "");
  world.said = () => JSON.parse(readFileSync(noticesFile(world.env), "utf8")).agents;
  /** Записать паузу, которая началась и всех остановила. */
  world.pause = (rows, now) => { const state = markStopped(beginPause(null, rows, { now }), () => false); writePause(state, world.env); return state; };
  try { await run(world); } finally {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
    removeTestDir(root);
  }
}

// --- решения --------------------------------------------------------------------------------

test("что сказать: по тому, что с агентом на деле", () => {
  const now = new Date();
  const rows = [row("claude:busy"), row("codex:bg", "idle", { background: ["sleep 600"] }), row("claude:quiet", "idle"), row("secretary:sec", "online")];
  const paused = beginPause(null, rows, { now });
  assert.deepEqual(dueNotices(paused, null, now), [], "ещё не остановлены — «на паузе» было бы неправдой");
  const partly = markStopped(paused, (key) => key === "codex:bg");
  assert.deepEqual(dueNotices(partly, null, now).map((n) => [n.key, n.text]), [["claude:busy", "paused"], ["claude:quiet", "paused"], ["secretary:sec", "paused"]], "не остановленному не пишется");

  const lifted = endPause(partly, { now });
  assert.deepEqual(dueNotices(lifted, null, now).map((n) => [n.key, n.text]), [["claude:quiet", "idle"]], "занятые ещё не поднялись");
  const texts = (state) => Object.fromEntries(dueNotices(state, null, after(now, 12)).map((n) => [n.key, n.text]));
  const asked = resumeStep(lifted, { now, liveOf: dead }).state;
  assert.deepEqual(texts(asked), { "claude:quiet": "idle" }, "запуск попросили — это ещё не «продолжает»");
  assert.deepEqual(texts(resumed(lifted, "working", now)), { "claude:busy": "working", "claude:quiet": "idle", "secretary:sec": "online" }, "кого пауза не остановила — тому и о снятии не пишется");
  assert.equal(texts(resumed(lifted, "working", now, { messaged: false }))["claude:busy"], "online", "продолжить ему не передали");
  for (const code of CANNOT_WORK.filter((c) => c !== "starting")) assert.equal(texts(resumed(lifted, code, now))["claude:busy"], "blocked", code);
  assert.equal(texts(markFailed(asked, "claude:busy", now))["claude:busy"], "failed");
});

test("что уже сказано — не повторяется; старое не догоняет", () => {
  const now = new Date();
  const paused = markStopped(beginPause(null, [row("claude:a")], { now }), () => false);
  const said = (event, told) => ({ agents: { "claude:a": { event, told } } });
  assert.deepEqual(dueNotices(paused, said(`paused:${paused.since}`, null), now), []);
  assert.equal(dueNotices(paused, said("resumed:earlier", "resumed"), now).length, 1);
  assert.equal(dueNotices(paused, said("resumed:earlier", "paused"), now).length, 1, "«снята» не дошла, но эта пауза — новая: сказать о ней");
  const over = resumed(endPause(paused, { now }), "idle", now);
  assert.equal(over.state, "off");
  assert.equal(dueNotices(over, said(`paused:${paused.since}`, "paused"), after(now, 60)).length, 1);
  assert.deepEqual(dueNotices(over, null, after(now, 2 * 3600)), [], "подъём кончился давно");
  const { finishedAt: _none, ...legacy } = over;
  assert.deepEqual(dueNotices(legacy, null, now), [], "пауза прошлой версии панели, законченная до обновления");
});

test("пауза, оборвавшая подъём, для агента не кончалась: второго «на паузе» нет — кроме нового срока; о снятии он узнает", () => {
  const now = new Date();
  const first = markStopped(beginPause(null, [row("claude:a")], { now }), () => false);
  const lifting = resumeStep(endPause(first, { now: after(now, 5) }), { now: after(now, 5), liveOf: dead }).state;
  const said = (told) => ({ agents: { "claude:a": { event: "earlier", told } } });
  const until = after(now, 3600).toISOString();
  const again = (choice = {}, rows = []) => markStopped(beginPause(lifting, rows, { now: after(now, 8), ...choice }), () => false);
  assert.deepEqual(dueNotices(again(), said("paused"), now), []);
  assert.deepEqual(dueNotices(again({}, [row("claude:a", "idle")]), said("paused"), now), [], "уже поднявшийся — так же");
  assert.deepEqual(dueNotices(again({ until }), said("paused"), now).map((n) => n.text), ["paused_until"], "срок сменился — прежнее сообщение врёт");
  assert.deepEqual(dueNotices(again({ until }), said(`paused ${until}`), now), []);
  assert.deepEqual(dueNotices(again({ program: "game.exe" }), said(`paused ${until}`), now).map((n) => n.text), ["paused_program"]);
  assert.equal(dueNotices(again(), said("resumed"), now).length, 1, "о снятии уже слышал — он снова на паузе");
  // Сняли раньше, чем остановка подтвердилась: знающий «на паузе» о снятии всё равно услышит.
  const quick = beginPause(lifting, [row("claude:a")], { now: after(now, 8) });
  const over = resumed(endPause(quick, { now: after(now, 9) }), "idle", after(now, 9));
  assert.deepEqual(dueNotices(over, said("paused"), after(now, 30)).map((n) => n.text), ["working"]);
  assert.deepEqual(dueNotices(over, null, after(now, 30)), []);
});

test("панель обновили посреди паузы: о давней паузе и о её конце не пишется", () => {
  const now = new Date();
  const old = beginPause(null, [row("claude:a"), row("claude:b", "idle")], { now });
  old.agents = old.agents.map(({ stopped: _stopped, continued: _continued, ...a }) => a);
  assert.deepEqual(dueNotices(markStopped(old, () => false), null, now), []);
  assert.deepEqual(dueNotices(resumed(endPause(old, { now }), "idle", now), null, after(now, 12)), []);
});

test("тексты: на каждом языке, с пометкой панели, без пустых подстановок; коды состояний — из каталога", () => {
  const codes = AGENT_STATES.map((s) => s.code);
  assert.deepEqual(CANNOT_WORK.filter((code) => !codes.includes(code)), []);
  const state = { since: new Date(2026, 0, 5, 14, 0).toISOString(), until: new Date(2026, 0, 5, 16, 40).toISOString(), program: "game.exe" };
  for (const { id } of availableLanguages()) {
    const t = translator(id);
    const seen = new Set();
    for (const text of ["paused", "paused_until", "paused_program", "working", "online", "idle", "blocked", "failed"]) {
      const said = noticeText({ text, upState: "limit" }, state, t);
      assert.ok(isServiceText(said) && !/[{}]|pause\.chat/.test(said), `${id} ${text}: ${said}`);
      seen.add(said);
    }
    assert.equal(seen.size, 8, "тексты различаются");
    assert.match(noticeText({ text: "paused_until" }, state, t), /16:40/);
    assert.match(noticeText({ text: "paused_program" }, state, t), /game\.exe/);
    assert.ok(noticeText({ text: "blocked", upState: "limit" }, state, t).includes(t("state.limit.label")));
    assert.notEqual(noticeText({ text: "idle" }, state, t, { sleepEnabled: false }), noticeText({ text: "idle" }, state, t, { sleepEnabled: true }), "сон выключен — на сообщение не проснётся");
  }
});

// --- отправка ---------------------------------------------------------------------------------

test("каждый движок, «сессия на чат» и секретарь: свой бот пишет владельцу — по разу на паузу и на снятие, и это в архиве чата", () => sandbox(async (w) => {
  const agents = [...ENGINES.map((engine) => ({ id: `a-${engine}`, engine })), { id: "chats", engine: "claude", chatRouting: { mode: "per-chat" } }];
  w.agents(agents);
  w.secretary("sec", { operatorChatId: "77" });
  const now = new Date();
  const paused = w.pause([...agents.map((a) => row(`${a.engine}:${a.id}`)), row("secretary:sec", "online")], now);
  await Promise.all([runPauseNotices(w.env), runPauseNotices(w.env)]);
  await runPauseNotices(w.env);
  const ids = [...agents.map((a) => a.id), "sec"];
  const seen = () => w.calls.map((c) => `${c.token} ${c.chat_id}`).sort();
  const everyone = ids.map((id) => `${tokenFor(id)} ${id === "sec" ? "77" : OWNER}`).sort();
  assert.deepEqual(seen(), everyone, `два процесса и повтор — всё равно по одному: ${w.log()}`);
  assert.ok(w.calls.every((c) => c.method === "sendMessage" && c.disable_notification === true && c.text.startsWith("⚙️ Панель:")));

  w.calls.length = 0;
  writePause(resumed(endPause(paused, { now }), "idle", now), w.env);
  await runPauseNotices(w.env);
  await runPauseNotices(w.env);
  assert.deepEqual(seen(), everyone);
  const ru = translator("ru");
  assert.ok(w.calls.find((c) => c.token === tokenFor("chats")).text.endsWith(ru("pause.chat.working")));
  assert.ok(w.calls.find((c) => c.token === tokenFor("sec")).text.endsWith(ru("pause.chat.online")));
  for (const agent of agents) {
    const log = readFileSync(join(stateDirOf({ ...agent, project: "p" }, w.env), engineOf(agent.engine).runtimeSubdir, "chat-log", `${OWNER}.jsonl`), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(log.map((m) => m.mine), [true, true], agent.id);
    assert.equal(log[1].text, `⚙️ Панель: ${ru("pause.chat.working")}`);
  }
}));

test("адресат — только личка владельца: 2FA верит одобренному списку, а не файлу; кого не определить — тишина и строка журнала", () => sandbox(async (w) => {
  const kind = guardKindOf("claude");
  w.agents(["mine", "edited", "foreign", "crowd"].map((id) => ({ id, engine: "claude" })));
  w.secretary("sec", { operatorChatId: "77" });
  w.secretary("group", { operatorChatId: "-100200" });
  w.access({ id: "crowd", engine: "claude" }, [OWNER, STRANGER]);
  assert.equal(ownerChatOf({ id: "crowd", engine: "claude" }, w.env), "", "без 2FA и с двумя людьми владельца не узнать");
  assert.equal(operatorChatOf("group", w.env), "", "группа — не личка");

  const at = 1_900_000_000_000;
  const { secret } = beginEnrollment(w.env, { ownerUserId: OWNER, now: at });
  confirmEnrollment(w.env, totp(base32Decode(secret), at / 1000), at);
  w.access({ id: "foreign", engine: "claude" }, [STRANGER]);
  for (const id of ["mine", "edited", "foreign"]) writeApproval(w.env, kind, id, readProjection(kind, id, { env: w.env }).projection, "test");
  writeApproval(w.env, "secretary", "sec", readProjection("secretary", "sec", { env: w.env }).projection, "test");
  // После одобрения файлы поправил сам агент: себе — чужой человек и чужой оператор.
  w.access({ id: "edited", engine: "claude" }, [STRANGER]);
  w.secretary("sec", { operatorChatId: STRANGER });

  w.pause([...["mine", "edited", "foreign", "crowd", "gone"].map((id) => row(`claude:${id}`)), row("secretary:sec", "online"), row("secretary:group", "online")], new Date());
  await runPauseNotices(w.env);
  assert.deepEqual(w.calls.map((c) => [c.token, c.chat_id]).sort(), [[tokenFor("mine"), OWNER], [tokenFor("edited"), OWNER], [tokenFor("sec"), "77"]].sort());
  for (const key of ["claude:foreign", "claude:crowd", "claude:gone", "secretary:group"]) assert.match(w.log(), new RegExp(`${key}: .*не отправлено`), key);
}));

test("429 и нет соединения — повтор; отказ и неясный ответ — без повтора; токена в журнале нет", () => sandbox(async (w) => {
  w.agents(["flood", "refused", "longflood"].map((id) => ({ id, engine: "claude" })));
  w.pause(["flood", "refused", "longflood"].map((id) => row(`claude:${id}`)), new Date());
  const error = (code, extra = {}) => ({ ok: false, error_code: code, description: "x", ...extra });
  w.answer = (token, n) => (token === tokenFor("flood") && n === 1 ? error(429, { parameters: { retry_after: 7 } })
    : token === tokenFor("refused") ? error(403) : token === tokenFor("longflood") ? error(429, { parameters: { retry_after: 3600 } }) : undefined);
  const waits = [];
  await runPauseNotices(w.env, { wait: async (ms) => { waits.push(ms); } });
  const count = (id) => w.calls.filter((c) => c.token === tokenFor(id)).length;
  assert.deepEqual([count("flood"), count("refused"), count("longflood")], [2, 1, 1]);
  assert.deepEqual(waits, [7000]);
  assert.deepEqual(Object.fromEntries(Object.entries(w.said()).map(([key, a]) => [key, [a.result, a.told]])), { "claude:flood": ["sent", "paused"], "claude:refused": ["failed", null], "claude:longflood": ["failed", null] });

  // Сеть: сервера нет — соединение не состоялось, повторы; токен бывает в адресе запроса.
  w.agents([{ id: "offline", engine: "claude" }]);
  w.pause([row("claude:offline")], new Date(Date.now() + 1000));
  waits.length = 0;
  const closed = createServer();
  await new Promise((done) => closed.listen(0, "127.0.0.1", done));
  const { port } = closed.address();
  await new Promise((done) => closed.close(done));
  await runPauseNotices({ ...w.env, AGENT_CONSOLE_TELEGRAM_API: `http://127.0.0.1:${port}` }, { wait: async (ms) => { waits.push(ms); } });
  assert.deepEqual(waits, [2000, 5000, 15_000]);
  assert.match(w.log(), /claude:offline: .*network TypeError/);
  assert.doesNotMatch(w.log(), /1234567\d:/);

  // Соединение оборвалось, когда запрос уже принят: «fetch failed» тот же, но сообщение могло дойти.
  w.agents([{ id: "reset", engine: "claude" }]);
  w.pause([row("claude:reset")], new Date(Date.now() + 1500));
  w.answer = () => "reset";
  waits.length = 0;
  await runPauseNotices(w.env, { wait: async (ms) => { waits.push(ms); } });
  assert.deepEqual([count("reset"), waits, w.said()["claude:reset"].told], [1, [], "paused"]);
  w.answer = () => undefined;

  // Ответа не дождались: сообщение могло дойти — второго нет.
  w.agents([{ id: "unsure", engine: "claude" }]);
  w.pause([row("claude:unsure")], new Date(Date.now() + 2000));
  let sends = 0;
  await runPauseNotices(w.env, { send: async () => { sends++; throw new OwnerMessageError("network TimeoutError", "uncertain"); } });
  await runPauseNotices(w.env, { send: async () => { sends++; } });
  assert.equal(sends, 1);
  assert.equal(w.said()["claude:unsure"].told, "paused", "считаем, что человек его видел");
}));

test("процесс убит посреди отправки: следующий не повторяет начатое и досылает остальное", () => sandbox(async (w) => {
  const state = w.pause([row("claude:a"), row("claude:b")], new Date());
  writeFileSync(noticesFile(w.env), JSON.stringify({ version: 1, agents: { "claude:a": { event: `paused:${state.since}`, result: "sending", told: "paused" }, "claude:old": { event: "x", told: "paused" } } }));
  const sent = [];
  await runPauseNotices(w.env, { target: (n) => n.key, send: async (key) => { sent.push(key); } });
  assert.deepEqual(sent, ["claude:b"]);
  assert.deepEqual(Object.keys(w.said()).sort(), ["claude:a", "claude:b"], "агентов прошлых пауз файл не копит");
}));

test("пауза снята, пока «на паузе» ждёт повтора: оно не уходит, уходит «пауза снята»; пауза снова — второго «на паузе» нет", () => sandbox(async (w) => {
  const now = new Date();
  const paused = w.pause([row("claude:slow", "idle"), row("claude:busy")], now);
  const sent = [];
  let tries = 0;
  const send = async (key, text) => {
    if (key === "claude:slow" && ++tries === 1) throw new OwnerMessageError("HTTP 429", "flood", 5000);
    sent.push([key, text]);
  };
  const target = (n) => n.key;
  const ru = translator("ru");
  const said = (key) => sent.filter(([k]) => k === key).map(([, text]) => text.replace(/^⚙️ Панель: /, ""));
  await runPauseNotices(w.env, { target, send, wait: async () => { writePause(endPause(paused, { now: after(now, 5) }), w.env); } });
  assert.deepEqual(said("claude:slow"), [ru("pause.chat.idle")], "опоздавшее «на паузе» после снятия было бы неправдой");
  assert.deepEqual(said("claude:busy"), [ru("pause.chat.paused")], "ещё не поднялся — о снятии пока молчим");

  // Новая пауза посреди подъёма: busy о снятии не слышал — повтора нет; slow слышал — он снова на паузе.
  writePause(markStopped(beginPause(readPause(w.env), [], { now: after(now, 8) }), () => false), w.env);
  await runPauseNotices(w.env, { target, send });
  assert.deepEqual(said("claude:busy"), [ru("pause.chat.paused")]);
  assert.deepEqual(said("claude:slow"), [ru("pause.chat.idle"), ru("pause.chat.paused")]);

  writePause(resumed(endPause(readPause(w.env), { now: after(now, 20) }), "working", after(now, 20)), w.env);
  await runPauseNotices(w.env, { target, send });
  assert.deepEqual(said("claude:busy"), [ru("pause.chat.paused"), ru("pause.chat.working")]);
  assert.deepEqual(said("claude:slow").at(-1), ru("pause.chat.idle"));
}));

test("одновременно — не больше предела; появившееся во время отправки подбирает тот же процесс", () => sandbox(async (w) => {
  const now = new Date();
  const keys = Array.from({ length: 3 * NOTICE_LIMIT }, (_, i) => `claude:a${i}`);
  const state = beginPause(null, keys.map((key) => row(key)), { now });
  writePause(markStopped(state, (key) => key === keys.at(-1)), w.env); // последний ещё останавливается
  let active = 0;
  let most = 0;
  const sent = [];
  await runPauseNotices(w.env, { target: (n) => n.key, send: async (key) => {
    most = Math.max(most, ++active);
    if (sent.length === 0) writePause(markStopped(state, () => false), w.env);
    sent.push(key);
    await sleep(5);
    active--;
  } });
  assert.equal(most, NOTICE_LIMIT);
  assert.deepEqual([...sent].sort(), [...keys].sort());
}));

test("нечего сказать — отправка не запускается", () => sandbox(async (w) => {
  let starts = 0;
  const start = () => { starts++; };
  announcePause(w.env, { start });
  writePause(beginPause(null, [row("claude:a")], { now: new Date() }), w.env);
  announcePause(w.env, { start });
  assert.equal(starts, 0, "никто ещё не остановлен");
}));

test("остановлен — отправка запущена, сказано — больше нет; сбой запуска паузе не мешает", () => sandbox(async (w) => {
  let starts = 0;
  const start = () => { starts++; };
  w.pause([row("claude:a")], new Date());
  announcePause(w.env, { start });
  assert.equal(starts, 1);
  await runPauseNotices(w.env, { target: () => null, send: async () => {} });
  announcePause(w.env, { start });
  assert.equal(starts, 1);
  writePause(endPause(readPause(w.env), { now: new Date() }), w.env);
  writePause(markFailed(readPause(w.env), "claude:a"), w.env);
  assert.doesNotThrow(() => announcePause(w.env, { start: () => { throw new Error("нет Node"); } }));
  assert.match(w.log(), /нет Node/);
}));

test("отправка не доделала (файл занят): отметка остаётся, супервизор просит снова — не больше пяти раз; доделала — отметки нет", () => sandbox(async (w) => {
  let starts = 0;
  const start = () => { starts++; };
  const sent = [];
  const send = { target: (n) => n.key, send: async (key) => { sent.push(key); } };
  const minute = () => Date.now() + 61_000;
  w.pause([row("claude:a")], new Date());
  mkdirSync(noticesFile(w.env)); // на месте файла папка: ни прочитать, ни записать
  announcePause(w.env, { start });
  await runPauseNotices(w.env, send);
  assert.deepEqual([starts, sent], [1, []]);
  assert.match(w.log(), /отправка прервана/);
  assert.deepEqual([noticesOverdue(w.env), noticesOverdue(w.env, minute())], [false, true], "минуту ждём идущую отправку");
  removeTestDir(noticesFile(w.env));
  announcePause(w.env, { retry: true, start });
  await runPauseNotices(w.env, send);
  assert.deepEqual([starts, sent, noticesOverdue(w.env, minute())], [2, ["claude:a"], false]);

  writePause(endPause(readPause(w.env), { now: new Date() }), w.env);
  writePause(markFailed(readPause(w.env), "claude:a"), w.env);
  announcePause(w.env, { start });
  for (let i = 0; i < 20 && noticesOverdue(w.env, minute()); i++) announcePause(w.env, { retry: true, start });
  assert.equal(starts, 2 + 1 + 5, "первая и пять повторов");
}));

test("обычный зов каждые 10 с не сбрасывает счёт повторов и не запускает отправку снова; новое сообщение — сбрасывает", () => sandbox(async (w) => {
  let starts = 0;
  const start = () => { starts++; };
  const minute = () => Date.now() + 61_000;
  const spin = () => {
    for (let i = 0; i < 20; i++) {
      announcePause(w.env, { start });
      if (noticesOverdue(w.env, minute())) announcePause(w.env, { retry: true, start });
    }
  };
  w.pause([row("claude:a")], new Date());
  spin();
  assert.equal(starts, 1 + 5, "первая и пять повторов, сколько бы раз ни звали");
  assert.equal(noticesOverdue(w.env, minute()), false);
  // Появилось новое сообщение (пауза снята, агент не запустился) — счёт заново.
  writePause(endPause(readPause(w.env), { now: new Date() }), w.env);
  writePause(markFailed(readPause(w.env), "claude:a"), w.env);
  spin();
  assert.equal(starts, 2 * (1 + 5));
  // Дошло — ни отметки, ни памяти об отказе.
  await runPauseNotices(w.env, { target: () => null, send: async () => {} });
  spin();
  assert.equal(starts, 2 * (1 + 5));
}));

test("подъём отменил владелец — ни «продолжает», ни «не запустился»", () => {
  const paused = beginPause(null, [row("claude:a")], { now: new Date() });
  const over = endPause(markStopped(paused, () => false), { now: new Date() });
  const { state } = dismissFromResume(over, ["claude:a"]);
  assert.equal(state.state, "off");
  assert.deepEqual(dueNotices(state, null), []);
  assert.equal(dueNotices(markFailed(over, "claude:a"), null).length, 1, "негатив-контроль");
});

test("замок долгой работы: занят — сразу отказ, снят — свободен; оставшийся от мёртвого — перехвачен", () => sandbox(async (w) => {
  const lock = join(w.root, "run.lock");
  const release = tryFileLock(lock, { staleMs: 60_000, alive: () => true });
  assert.equal(typeof release, "function");
  assert.equal(tryFileLock(lock, { staleMs: 60_000, alive: () => true }), null);
  await sleep(250);
  const taken = tryFileLock(lock, { staleMs: 60_000, alive: () => false });
  assert.equal(typeof taken, "function");
  release();
  assert.ok(existsSync(lock), "прежний владелец чужой замок не снимает");
  taken();
  assert.equal(existsSync(lock), false);
}));

test("настоящий путь: команда pause-cli.mjs отвечает сразу, а сообщение шлёт отдельный процесс", { timeout: 120_000 }, () => sandbox(async (w) => {
  w.agents([{ id: "quiet", engine: "claude" }]);
  const cli = (command, input) => {
    const file = join(w.root, "in.json");
    writeFileSync(file, JSON.stringify(input));
    const run = spawnSync(process.execPath, [CLI, command, "--input", file], { env: w.env, encoding: "utf8", windowsHide: true, timeout: 60_000 });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    return JSON.parse(run.stdout);
  };
  const heard = async (count) => {
    const lock = join(w.env.AGENT_CONSOLE_HOME, "runtime", "pause-notices.lock");
    // Отметку «есть несказанное» отправка снимает последним делом.
    for (let i = 0; i < 600 && (w.calls.length < count || existsSync(lock) || existsSync(lock.replace(/lock$/, "due"))); i++) await sleep(100);
    assert.equal(w.calls.length, count, w.log());
  };
  cli("on", { value: "on", rows: [row("claude:quiet", "idle")] });
  cli("stopped", { up: [] });
  await heard(1);
  cli("off", {});
  await heard(2);
  cli("announce", {});
  const ru = translator("ru");
  assert.deepEqual(w.calls.map((c) => c.text), [`⚙️ Панель: ${ru("pause.chat.paused")}`, `⚙️ Панель: ${ru("pause.chat.idle")}`]);
}));
