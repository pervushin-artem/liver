// Роутер чатов: сбой одного чата не останавливает остальные, а сообщение уходит из очереди
// только после передачи в открытую сессию (находки независимой проверки и свои, 30.11.2026).
// Настоящий router.mjs, поддельный Bot API и заглушка claude.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createConnection } from "node:net";
import { fileURLToPath } from "node:url";

import { runRouter } from "../claude-router/router.mjs";
import { startSession } from "../claude-router/session-runner.mjs";
import { MAX_LINE } from "../console-core/json-lines.mjs";
import { chatRouterEndpoint } from "../console-core/platform/endpoint.mjs";
import { startFakeBotApi } from "./fixtures/fake-bot-api.mjs";

const FAKE_CLAUDE = fileURLToPath(new URL("./fixtures/fake-claude.mjs", import.meta.url));
const OWNER = 7001;
const OTHER = 7002;

async function waitFor(fn, what) {
  for (const end = Date.now() + 15_000; Date.now() < end;) {
    const value = fn();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`не дождались: ${what}`);
}

async function withRouter(run, specExtra = {}, prepare = () => {}, options = {}) {
  const root = mkdtempSync(join(tmpdir(), "router-faults-"));
  const at = (...parts) => join(root, ...parts);
  for (const dir of ["state", "console", "project"]) mkdirSync(at(dir));
  writeFileSync(at("state", ".env"), "TELEGRAM_BOT_TOKEN=123456:TEST_TOKEN_NOT_REAL_000000\n");
  writeFileSync(at("state", "access.json"), JSON.stringify({ dmPolicy: "allowlist", allowFrom: [String(OWNER), String(OTHER)], groups: {} }));
  prepare(at);
  const api = await startFakeBotApi();
  const log = at("claude.log");
  const env = { ...process.env, AGENT_CONSOLE_TEST: "1", AGENT_CONSOLE_TELEGRAM_API: api.url, FAKE_CLAUDE_HOME: at("home"), FAKE_CLAUDE_LOG: log, TELEGRAM_STATE_DIR: at("state"), USERPROFILE: root, TELEGRAM_ACCESS_MODE: "", TELEGRAM_APPROVED_ACCESS: "" };
  const router = await runRouter({
    agentId: "agent-a", workDir: at("project"), stateDir: at("state"), consoleHome: at("console"), model: "x", rolePrompt: "Роль.", guide: "",
    ownerUserId: String(OWNER), guardEnrolled: false, baseSettings: {}, claudeCommand: [process.execPath, FAKE_CLAUDE],
    pollTimeoutSeconds: 1, dispatchMs: 25, retryMs: 50, stopGraceMs: 3000, chatRouting: { maxLiveChats: 3, botLoop: { debounceMs: 0 } }, ...specExtra,
  }, { env, ...options });
  const t = {
    at, api, router,
    dm: (from, text, extra = {}) => api.push({ message: { message_id: Math.floor(Math.random() * 1e6), date: 1, chat: { id: from, type: "private" }, from: { id: from, is_bot: false }, text, ...extra } }),
    turns: (text) => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []).filter((e) => e.ev === "turn" && e.text.includes(text)),
    queue: (id) => readdirSync(at("state", "chats", `dm-${id}`, "queue")).length,
  };
  try { await run(t); } finally {
    await router.stop();
    await api.close();
    removeTestDir(root);
  }
}

test("обёртка процессов ещё готовится — сессия не начинается, сообщение ждёт в очереди; готова или сбой — ход идёт", async () => {
  for (const finish of ["resolve", "reject"]) {
    const gate = Promise.withResolvers();
    await withRouter(async (t) => {
      t.dm(OWNER, "пришло раньше обёртки");
      await waitFor(() => existsSync(t.at("state", "chats", `dm-${OWNER}`, "queue")) && t.queue(OWNER) === 1, "сообщение в очереди");
      await new Promise((r) => setTimeout(r, 300)); // десяток обходов (dispatchMs)
      assert.deepEqual([t.queue(OWNER), Boolean(t.router.chats.get(`dm-${OWNER}`)?.proc)], [1, false], "сессии нет");
      gate[finish](new Error("подготовка упала"));
      await waitFor(() => t.turns("пришло раньше обёртки").length, `ход после подготовки (${finish})`);
      await waitFor(() => t.queue(OWNER) === 0, "очередь пуста");
      assert.equal(t.turns("пришло раньше обёртки").length, 1);
    }, {}, () => {}, { prepare: () => gate.promise });
  }
});

test("канал инструментов: строка без конца длиннее предела и чужой секрет — разрыв, роутер жив", () => withRouter(async (t) => {
  const closed = (send) => new Promise((resolve, reject) => {
    const socket = createConnection(chatRouterEndpoint(t.at("state")));
    socket.on("error", () => {});
    socket.once("connect", () => send(socket));
    socket.once("close", () => resolve(true));
    setTimeout(() => { socket.destroy(); reject(new Error("роутер не разорвал подключение")); }, 10_000).unref();
  });
  // До секрета, без перевода строки: роутер не копит больше MAX_LINE.
  assert.equal(await closed((s) => { const piece = "x".repeat(1024 * 1024); for (let i = 0; i <= MAX_LINE / piece.length; i++) s.write(piece); }), true);
  assert.equal(await closed((s) => s.write(`${JSON.stringify({ hello: "0".repeat(64) })}\n`)), true);
  assert.equal(await closed((s) => s.write("не json\n")), true);
  t.dm(OWNER, "после чужих подключений");
  await waitFor(() => t.turns("после чужих подключений").length, "ход после чужих подключений");
}));

test("повреждённая очередь одного чата: остальные отвечают, статус пишется, после починки чат работает", () => withRouter(async (t) => {
  const broken = t.at("state", "chats", `dm-${OTHER}`);
  mkdirSync(broken, { recursive: true });
  writeFileSync(join(broken, "queue"), "не папка");
  await new Promise((r) => setTimeout(r, 200));
  t.dm(OWNER, "живой чат");
  await waitFor(() => t.turns("живой чат").length, "ход другого чата");
  const status = JSON.parse(readFileSync(t.router.statusFile, "utf8"));
  assert.ok(status.chats.some((c) => c.key === `dm-${OWNER}`));
  assert.ok(t.router.chats.get(`dm-${OTHER}`).failures > 0, "сбой действительно был");
  rmSync(join(broken, "queue"));
  t.dm(OTHER, "после починки");
  await waitFor(() => t.turns("после починки").length, "ход починенного чата");
}));

test("сообщение не легло в очередь чата: отложено, другие чаты работают, после починки приходит один раз", () => withRouter(async (t) => {
  const dir = t.at("state", "chats", `dm-${OTHER}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "queue"), "не папка");
  t.dm(OTHER, "не потеряйся");
  t.dm(OWNER, "соседний чат");
  await waitFor(() => t.turns("соседний чат").length, "ход соседнего чата");
  assert.equal(t.turns("не потеряйся").length, 0);
  // Иначе панель усыпит агента, а Telegram ради этого сообщения его уже не разбудит.
  const chatStatus = () => JSON.parse(readFileSync(t.router.statusFile, "utf8")).chats.find((c) => c.key === `dm-${OTHER}`);
  await waitFor(() => chatStatus()?.state === "queued" && chatStatus().queue >= 1, "чат с отложенным сообщением — «в очереди»");
  rmSync(join(dir, "queue"));
  await waitFor(() => t.turns("не потеряйся").length, "отложенное сообщение");
  await waitFor(() => readdirSync(t.at("state", "router", "unsaved")).length === 0, "запасная папка пуста");
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(t.turns("не потеряйся").length, 1);
}));

test("записать некуда вовсе: Telegram не получает подтверждения и отдаёт сообщение снова", () => withRouter(async (t) => {
  const queue = t.at("state", "chats", `dm-${OTHER}`, "queue");
  const aside = t.at("state", "router", "unsaved");
  mkdirSync(join(queue, ".."), { recursive: true });
  writeFileSync(queue, "не папка");
  writeFileSync(aside, "не папка");
  const before = t.router.offset;
  const { update_id: id } = t.dm(OTHER, "дождись места");
  // Роутер обязан запросить это же сообщение ещё раз, а не пойти дальше.
  await waitFor(() => t.api.calls.filter((c) => c.method === "getUpdates").length >= 3, "повторный опрос");
  await new Promise((r) => setTimeout(r, 1500));
  assert.ok(t.router.offset <= id, `offset ${before} → ${t.router.offset}, сообщение ${id}`);
  rmSync(queue);
  rmSync(aside);
  await waitFor(() => t.turns("дождись места").length, "сообщение после починки");
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(t.turns("дождись места").length, 1);
}));

const withOffset = (record) => (at) => {
  mkdirSync(at("state", "router"), { recursive: true });
  writeFileSync(at("state", "router", "offset.json"), JSON.stringify(record));
};

// Номера нового бота — с 51; смещение прежнего — с разных сторон от них.
for (const [what, offset] of [["чуть больше", 56], ["намного больше", 900_000], ["меньше", 11]]) {
  test(`боту сменили токен, смещение прежнего ${what} номеров нового: роутер принимает всё, каждое сообщение один раз`, () => withRouter(async (t) => {
    t.api.numberFrom(51);
    for (const text of ["первое новому боту", "второе новому боту"]) {
      const { update_id: id } = t.dm(OTHER, text);
      await waitFor(() => t.turns(text).length && t.router.offset === id + 1, text);
    }
    await new Promise((r) => setTimeout(r, 300));
    assert.deepEqual(["первое новому боту", "второе новому боту"].map((text) => t.turns(text).length), [1, 1]);
    assert.equal(t.api.calls.find((c) => c.method === "getUpdates").body.offset, 0, "смещение прежнего бота новому не послано");
    assert.deepEqual(JSON.parse(readFileSync(t.at("state", "router", "offset.json"), "utf8")), { offset: 53, botId: "123456" }, "только id бота, не токен");
  }, {}, withOffset({ offset, botId: "777" })));
}

test("тот же бот и запись без id бота: смещение остаётся, id записан до первого сообщения", async () => {
  for (const botId of ["123456", undefined]) {
    await withRouter(async (t) => {
      const saved = () => JSON.parse(readFileSync(t.at("state", "router", "offset.json"), "utf8"));
      assert.deepEqual(saved(), { offset: 3, botId: "123456" });
      for (const text of ["принятое раньше", "и это", "новое"]) t.dm(OTHER, text);
      await waitFor(() => t.turns("новое").length, "новое сообщение");
      assert.deepEqual([t.turns("принятое раньше").length, t.turns("и это").length], [0, 0]);
    }, {}, withOffset({ offset: 3, botId }));
  }
});

test("бот тот же, а номера начались заново: роутер принимает с начала, каждое сообщение один раз", () => withRouter(async (t) => {
  t.api.renumbered();
  t.dm(OTHER, "первое");
  await waitFor(() => t.turns("первое").length, "сообщение");
  const { update_id: id } = t.dm(OTHER, "второе");
  await waitFor(() => t.turns("второе").length && t.router.offset === id + 1, "смещение — по новым номерам");
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(t.turns("первое").length, 1);
  assert.equal(t.turns("второе").length, 1);
}, {}, withOffset({ offset: 900_000, botId: "123456" })));

test("мягкая остановка: начатый ход доводится, новое сообщение остаётся у Telegram, старая просьба не действует", () => withRouter(async (t) => {
  const request = t.at("state", "router", "stop.request");
  await waitFor(() => !existsSync(request), "просьба прошлого запуска убрана");
  assert.equal(t.router.draining, false);
  let drained = false;
  void t.router.drained.then(() => { drained = true; });
  const free = t.api.holdFile("slow");
  t.api.addFile("slow", "PNG");
  t.dm(OWNER, undefined, { text: undefined, caption: "уже принято", photo: [{ file_id: "slow", width: 1, height: 1 }] });
  await waitFor(() => t.router.chats.get(`dm-${OWNER}`)?.preparing, "подготовка сообщения");
  writeFileSync(request, "drain");
  await waitFor(() => readFileSync(t.at("state", "router", "status.json"), "utf8") && t.router.draining, "мягкая остановка");
  const before = t.router.offset;
  t.dm(OTHER, "пришло во время остановки");
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(drained, false, "подготовка ещё идёт");
  free();
  await waitFor(() => drained, "всё начатое закончено");
  assert.equal(t.router.offset, before, "новое не подтверждено: оно разбудит агента");
  assert.equal(t.turns("пришло во время остановки").length, 0);
  assert.equal(t.queue(OWNER), 1, "неначатое ждёт на диске");
}, {}, (at) => { mkdirSync(at("state", "router")); writeFileSync(at("state", "router", "stop.request"), "drain 2020-01-01T00:00:00.000Z"); }));

test("мягкая остановка: просьба, пришедшая во время запуска роутера, исполняется", () => withRouter(async (t) => {
  await Promise.race([t.router.drained, new Promise((_, fail) => setTimeout(() => fail(new Error("просьба потеряна")), 10_000).unref())]);
  assert.equal(existsSync(t.at("state", "router", "stop.request")), false);
}, {}, (at) => { mkdirSync(at("state", "router")); writeFileSync(at("state", "router", "stop.request"), `drain ${new Date().toISOString()}`); }));

test("запуск сессии бросает исключение: сообщение ждёт в очереди и уходит ровно один раз", () => withRouter(async (t) => {
  const real = t.router.store.ensure;
  let thrown = 0;
  t.router.store.ensure = (key, ...rest) => {
    if (key === `dm-${OTHER}` && t.fail) { thrown++; throw new Error("диск занят"); }
    return real(key, ...rest);
  };
  t.dm(OWNER, "прогрев");
  await waitFor(() => t.turns("прогрев").length, "прогрев");
  t.router.store.enqueue(`dm-${OTHER}`, { updateId: 77, chat: { kind: "dm", chatId: String(OTHER) }, messageId: "5", userId: String(OTHER), user: "u", text: "не потеряйся", ts: "" });
  t.fail = true;
  await waitFor(() => thrown >= 2, "повтор после сбоя");
  assert.equal(t.queue(OTHER), 1);
  t.dm(OWNER, "второй ход");
  await waitFor(() => t.turns("второй ход").length, "владелец работает");
  t.fail = false;
  await waitFor(() => t.turns("не потеряйся").length, "доставка");
  await waitFor(() => t.queue(OTHER) === 0, "очередь пуста");
  assert.equal(t.turns("не потеряйся").length, 1);
}));

test("claude не найден: чат блокируется, а не считается работающим; сообщение цело, роутер жив", () => withRouter(async (t) => {
  t.dm(OWNER, "привет");
  const chat = await waitFor(() => { const c = t.router.chats.get(`dm-${OWNER}`); return c?.blocked && c; }, "блокировка");
  assert.equal(chat.proc, null);
  assert.equal(t.queue(OWNER), 1);
  const before = t.api.calls.length;
  await waitFor(() => t.api.calls.length > before, "опрос Telegram продолжается");
}, { claudeCommand: [join(tmpdir(), "нет-такой-программы-claude")] }));

test("очень длинная инструкция не мешает запуску и не видна в аргументах", () => withRouter(async (t) => {
  t.dm(OWNER, "длинная роль");
  await waitFor(() => t.turns("длинная роль").length, "ход");
}, { rolePrompt: "Строка роли. ".repeat(8000) }));

test("долгая загрузка в одном чате не держит другой и не теряет сообщение", () => withRouter(async (t) => {
  t.api.addFile("slow", "x");
  const release = t.api.holdFile("slow");
  try {
    t.dm(OTHER, undefined, { caption: "с картинкой", photo: [{ file_id: "slow", file_unique_id: "s", width: 1, height: 1 }] });
    await waitFor(() => t.router.chats.get(`dm-${OTHER}`)?.preparing, "загрузка началась");
    t.dm(OWNER, "не жду картинку");
    await waitFor(() => t.turns("не жду картинку").length, "ход другого чата");
    assert.equal(t.turns("с картинкой").length, 0);
    assert.equal(t.queue(OTHER), 1);
  } finally { release(); }
  await waitFor(() => t.turns("с картинкой").length, "ход с картинкой");
  await waitFor(() => t.queue(OTHER) === 0, "очередь пуста");
  assert.equal(t.turns("с картинкой").length, 1);
}));

test("сессия закрылась во время загрузки: сообщение остаётся и приходит новой сессии", () => withRouter(async (t) => {
  t.dm(OTHER, "первый ход");
  await waitFor(() => t.turns("первый ход").length, "первый ход");
  const chat = t.router.chats.get(`dm-${OTHER}`);
  await waitFor(() => !chat.inTurn, "ход закончен");
  const first = chat.proc;
  t.api.addFile("slow", "x");
  const release = t.api.holdFile("slow");
  try {
    t.dm(OTHER, undefined, { caption: "не потеряйся", photo: [{ file_id: "slow", file_unique_id: "s", width: 1, height: 1 }] });
    await waitFor(() => chat.preparing, "загрузка началась");
    first.end();
  } finally { release(); }
  await waitFor(() => t.turns("не потеряйся").length, "доставка новой сессии");
  assert.notEqual(chat.proc, first);
  assert.equal(t.turns("не потеряйся").length, 1);
}));

test("отправленное не удалилось из очереди — второй раз в сессию не уходит", () => withRouter(async (t) => {
  const real = t.router.store.dequeue;
  let failures = 0;
  t.router.store.dequeue = (items) => {
    if (items.length && failures < 3) { failures++; throw new Error("файл занят"); }
    return real(items);
  };
  t.dm(OWNER, "ровно один раз");
  await waitFor(() => failures === 3 && t.queue(OWNER) === 0, "удаление с четвёртого раза");
  // Сессия записывает ход не сразу (под нагрузкой — дольше 300 мс): ждём первый, потом — что второго нет.
  await waitFor(() => t.turns("ровно один раз").length, "ход дошёл");
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(t.turns("ровно один раз").length, 1);
}));

test("закрываемая и не запустившаяся сессия сообщений не принимает", async () => {
  const dir = mkdtempSync(join(tmpdir(), "session-"));
  const start = (command) => {
    let onExit;
    const exit = new Promise((r) => { onExit = (code) => r(code); });
    let exits = 0;
    const session = startSession({ command, args: [], cwd: dir, env: process.env, mcpFile: join(dir, "mcp.json"), mcpServer: { command: "x", args: [] }, secret: "s", pipeName: "p", expected: {}, onExit: (code) => { exits++; onExit(code); } });
    return { session, exit, exits: () => exits };
  };
  try {
    const live = start([process.execPath, "-e", "process.stdin.resume()"]);
    assert.equal(live.session.send("раз"), true);
    live.session.end();
    assert.equal(live.session.send("два"), false);
    assert.equal(await live.exit, 0);
    assert.equal(live.session.send("три"), false);
    const missing = start([join(dir, "нет такой программы")]);
    assert.equal(await missing.exit, -1);
    assert.equal(missing.session.send("раз"), false);
    assert.equal(await missing.session.waitVerified(), false);
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual([live.exits(), missing.exits()], [1, 1]);
  } finally { removeTestDir(dir); }
});
