// Цена обхода чатов роутером: о простаивающем чате — одно обращение к диску за обход (не легла ли
// команда панели), файлы его не читаются, а команды, входящие и правки мимо роутера замечаются. Счёт — обращения node:fs к папкам
// чатов в настоящем роутере (поддельный Bot API, заглушка claude), а не время: оно зависит от машины.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";

import { runRouter } from "../claude-router/router.mjs";
import { DO, OWNER, STRANGER, dm, setup, waitFor } from "./helpers/chat-router.mjs";

const CHATS = 30;
const PASSES = 20;
const SESSION = "00000000-0000-4000-8000-000000000001";
const COUNTED = ["readFileSync", "readdirSync", "existsSync", "statSync", "openSync", "writeFileSync", "renameSync", "mkdirSync", "rmSync"];

/** Сколько раз за run() синхронный node:fs обратился к путям, где встречается part. */
async function countFs(part, run) {
  const real = Object.fromEntries(COUNTED.map((name) => [name, fs[name]]));
  const seen = {};
  for (const name of COUNTED) {
    fs[name] = (path, ...rest) => {
      if (String(path).includes(part)) seen[name] = (seen[name] ?? 0) + 1;
      return real[name](path, ...rest);
    };
  }
  syncBuiltinESMExports();
  try { await run(); } finally {
    Object.assign(fs, real);
    syncBuiltinESMExports();
  }
  return { seen, total: Object.values(seen).reduce((sum, n) => sum + n, 0) };
}

/** Чаты прошлого запуска: папка, состояние и номер сессии — как их оставляет роутер. */
function seedChats(stateDir, count) {
  for (let i = 0; i < count; i++) {
    const dir = join(stateDir, "chats", `dm-${9000 + i}`);
    for (const name of ["queue", "inbox", "outbox", "memory", "control"]) fs.mkdirSync(join(dir, name), { recursive: true });
    fs.writeFileSync(join(dir, "chat.json"), JSON.stringify({ key: `dm-${9000 + i}`, kind: "dm", chatId: String(9000 + i) }));
    fs.writeFileSync(join(dir, "state.json"), JSON.stringify({ started: true, live: false, pid: null }));
    fs.writeFileSync(join(dir, "session.id"), `${SESSION}\n`);
  }
}

/** Разговор прошлого запуска: --resume SESSION удастся. */
function seedTranscript(root) {
  fs.mkdirSync(join(root, "fake-home", "sessions"), { recursive: true });
  fs.writeFileSync(join(root, "fake-home", "sessions", `${SESSION}.jsonl`), "");
}

test(`простой: ${CHATS} спящих чатов не читаются с диска, а команда панели и новое сообщение видны сразу`, async (t) => {
  // Обходы зовёт тест: счёт не зависит от того, сколько их успело пройти.
  const s = await setup({ spec: { dispatchMs: 3_600_000 }, before: ({ stateDir }) => seedChats(stateDir, CHATS) });
  try {
    await s.router.dispatch();
    await new Promise((r) => setTimeout(r, 2500)); // первые секунды папки команд читаются каждый обход (chat-controls.mjs)
    await s.router.dispatch();
    const { seen, total } = await countFs(`${join(s.stateDir, "chats")}`, async () => { for (let i = 0; i < PASSES; i++) await s.router.dispatch(); });
    t.diagnostic(`обращений к диску за ${PASSES} обходов ${CHATS} чатов: ${total} ${JSON.stringify(seen)}`);
    const status = JSON.parse(fs.readFileSync(s.router.statusFile, "utf8"));
    assert.equal(status.chats.length, CHATS, "статус — обо всех чатах");
    assert.ok(status.chats.every((c) => c.state === "sleeping" && c.sessionId === SESSION));
    // Запас в CHATS — на сверку раз в 30 с, если она пришлась на замер.
    assert.ok(seen.statSync <= CHATS * (PASSES + 1), `не больше обращения на чат за обход: ${JSON.stringify(seen)}`);
    assert.ok(total - seen.statSync <= CHATS * 6, `файлы чатов не читаются: ${JSON.stringify(seen)}`);

    fs.writeFileSync(join(s.stateDir, "chats", "dm-9003", "control", "1.json"), JSON.stringify({ action: "reset-context" }));
    await s.router.dispatch();
    const after = JSON.parse(fs.readFileSync(s.router.statusFile, "utf8")).chats;
    assert.deepEqual(after.filter((c) => c.sessionId !== SESSION).map((c) => c.key), ["dm-9003"], "сброшен только названный чат");
    s.api.push(dm(STRANGER, "привет"));
    await waitFor(() => fs.existsSync(join(s.stateDir, "chats", `dm-${STRANGER}`, "queue")) && fs.readdirSync(join(s.stateDir, "chats", `dm-${STRANGER}`, "queue")).some((n) => n.endsWith(".json")), 15_000, "сообщение в очереди");
    await s.router.dispatch();
    const chat = JSON.parse(fs.readFileSync(s.router.statusFile, "utf8")).chats.find((c) => c.key === `dm-${STRANGER}`);
    assert.ok(chat && (chat.queue === 1 || chat.pid), "новый чат и его очередь замечены тем же обходом");
  } finally { await s.close(); }
});

test("после перезапуска роутера чат продолжает тот же разговор, а положенное мимо роутера он замечает при сверке", async () => {
  const s = await setup({ spec: { recheckMs: 200 }, before: ({ root, stateDir }) => { seedChats(stateDir, 2); seedTranscript(root); } });
  try {
    const chat = join(s.stateDir, "chats", "dm-9001");
    fs.writeFileSync(join(chat, "queue", "00000000000007.json"), JSON.stringify({ updateId: 7, messageId: 7, text: "положено мимо", chat: { kind: "dm", chatId: "9001" }, user: "u", userId: "9001" }));
    const start = await waitFor(() => s.turns().find((e) => e.ev === "start"), 15_000, "запуск сессии");
    assert.equal(start.sid, SESSION, "номер сессии прежний");
    await waitFor(() => s.turns().some((e) => e.ev === "turn" && e.text.includes("положено мимо")), 15_000, "ход");
    assert.equal(fs.readFileSync(join(chat, "session.id"), "utf8").trim(), SESSION);
  } finally { await s.close(); }
});

// Испорченный state.json откладывается первой же записью поверх него. До конца первого хода разговор
// не должен сброситься, кто бы эту запись ни сделал.
const key = `dm-${OWNER}`;
const starts = (s) => s.turns().filter((e) => e.ev === "start");
const SLOW = DO({ sleep: 60_000 });
async function withBrokenState(run) {
  const s = await setup({ before: ({ root, stateDir }) => {
    const dir = join(stateDir, "chats", key);
    for (const name of ["queue", "control"]) fs.mkdirSync(join(dir, name), { recursive: true });
    fs.writeFileSync(join(dir, "session.id"), `${SESSION}\n`);
    fs.writeFileSync(join(dir, "state.json"), "{битый");
    seedTranscript(root);
  } });
  s.dir = join(s.stateDir, "chats", key);
  s.state = () => { try { return JSON.parse(fs.readFileSync(join(s.dir, "state.json"), "utf8")); } catch { return {}; } };
  s.resumed = async (count) => {
    const start = await waitFor(() => starts(s)[count - 1], 15_000, `запуск сессии ${count}`);
    assert.deepEqual([start.sid, start.args.includes("--resume")], [SESSION, true], `запуск ${count} продолжает разговор`);
    return start;
  };
  try { await run(s); } finally { await s.close(); }
}

test("испорченное состояние: команда панели до запуска сессии разговор не сбрасывает", () => withBrokenState(async (s) => {
  fs.writeFileSync(join(s.dir, "control", "1.json"), JSON.stringify({ action: "restart" }));
  await waitFor(() => s.state().updatedAt, 15_000, "запись поверх испорченного");
  s.api.push(dm(OWNER, "привет"));
  await s.resumed(1);
}));

test("испорченное состояние: сессия упала посреди первого хода — следующая продолжает разговор", () => withBrokenState(async (s) => {
  s.api.push(dm(OWNER, SLOW));
  const first = await s.resumed(1);
  await waitFor(() => s.state().pid, 15_000, "запись о запуске"); // на Windows это pid обёртки сессии
  assert.equal(s.state().started, true);
  process.kill(first.pid, "SIGKILL");
  await waitFor(() => s.state().live === false, 15_000, "запись о выходе");
  s.api.push(dm(OWNER, "после падения"));
  await s.resumed(2);
}));

test("испорченное состояние: роутер перезапущен посреди первого хода — разговор прежний", () => withBrokenState(async (s) => {
  s.api.push(dm(OWNER, SLOW));
  await s.resumed(1);
  await waitFor(() => s.state().pid, 15_000, "запись о запуске");
  await s.router.stop();
  s.router = await runRouter(s.spec, { env: s.env });
  s.api.push(dm(OWNER, "после перезапуска"));
  await s.resumed(2);
}));
