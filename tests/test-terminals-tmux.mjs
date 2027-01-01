// Консоли агентов в окне Liver на Linux и macOS: tmux-сессии `agent-<id>` сервера liver.
// tmux подменён: проверяются команды, кадры, темп и разбор; последний тест — настоящий tmux, где он есть.

import assert from "node:assert/strict";
import { test } from "node:test";

import { createConsoles, tmuxConsoles } from "../console-core/platform/consoles.mjs";
import { FRAME_MS, IDLE_FRAME_MS, QUIET_FRAMES, createTmuxTerminals, frame, hexKeys } from "../web-panel/terminals-tmux.mjs";
import { MAX_STREAMS } from "../web-panel/terminals.mjs";

function fakeTmux({ sessions = ["agent-dev", "other", "agent-x-2"], screens = ["первый\nэкран\n"] } = {}) {
  const calls = [];
  let shot = 0;
  const tmux = async (args) => {
    calls.push(args);
    const [cmd] = args;
    if (cmd === "list-sessions") return sessions.join("\n") + "\n";
    if (cmd === "has-session") { if (!sessions.includes(args[2].slice(1))) throw new Error("no session"); return ""; }
    // Снимок — одним запуском: курсор и размер, затем экран.
    if (cmd === "display-message") {
      assert.equal(args[args.indexOf(";") + 1], "capture-pane");
      if (!sessions.includes(args.at(-1).slice(1, -1))) throw new Error("no session");
      return `3,1,100,30\n${screens[Math.min(shot++, screens.length - 1)]}`;
    }
    return "";
  };
  return { tmux, calls, sessions, screens, shots: () => calls.filter(([cmd]) => cmd === "display-message").length };
}

function fakeRes() {
  const res = { lines: [], headers: null, writableEnded: false, handlers: {} };
  res.writeHead = (status, headers) => { res.status = status; res.headers = headers; };
  res.write = (chunk) => res.lines.push(JSON.parse(chunk));
  res.end = () => { res.writableEnded = true; };
  res.on = (event, fn) => { res.handlers[event] = fn; };
  return res;
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
/** Ждать события, а не срока: машина CI бывает медленной. */
async function until(happened, what, ms = 30_000) {
  for (const end = Date.now() + ms; !happened(); await wait(10)) assert.ok(Date.now() < end, `не дождались: ${what}`);
}

test("список: только сессии агентов, вкладка claude-<id>; нет сервера tmux — пусто", async () => {
  const t = createTmuxTerminals(fakeTmux());
  assert.deepEqual((await t.list()).map((x) => x.id), ["claude-dev", "claude-x-2"]);
  // Codex (16.12.2026): журнал моста — вкладка codex-<id>, как консоль Codex на Windows.
  const both = fakeTmux();
  both.sessions.push("codex-cx");
  const listed = await createTmuxTerminals(both).list();
  assert.deepEqual(listed.find((x) => x.kind === "codex"), { id: "codex-cx", kind: "codex", agentId: "cx", title: "cx" });
  const none = createTmuxTerminals({ tmux: async () => { throw new Error("no server"); } });
  assert.deepEqual(await none.list(), []);
});

test("кадр: строки — с \r\n, курсор на место; поток шлёт кадр только когда экран изменился", async () => {
  assert.equal(frame("a\nб\n", "3,1"), "\x1b[H\x1b[2Ja\r\nб\x1b[2;4H");
  const fake = fakeTmux({ screens: ["один\n", "один\n", "два\n"] });
  const t = createTmuxTerminals({ tmux: fake.tmux, frameMs: 20 });
  const res = fakeRes();
  assert.equal(await t.stream("claude-dev", res), true);
  await until(() => fake.shots() > 3, "четвёртый снимок");
  res.handlers.close();
  const snaps = res.lines.filter((l) => l.type === "snapshot");
  assert.deepEqual(snaps.map((s) => s.data.includes("один") ? "один" : "два"), ["один", "два"], "одинаковый кадр не повторяется");
  assert.equal(snaps[0].cols, 100);
  assert.equal(res.headers["Cache-Control"], "no-store");
  assert.ok(fake.calls.some((a) => a.includes("capture-pane") && a.at(-1) === "=agent-dev:"), "точное имя сессии");
});

// Окно не читает поток: кадры не копятся в очереди, а пропускаются; разошлась очередь —
// следующий кадр возвращает окну экран.
test("отставшему окну кадры не копятся: пропускаются, пока очередь не разойдётся, потом — свежий кадр", async () => {
  const fake = fakeTmux({ screens: ["один\n", "два\n", "три\n", "четыре\n"] });
  const t = createTmuxTerminals({ tmux: fake.tmux, frameMs: 20, backlogLimit: 100 });
  const res = fakeRes();
  res.writableLength = 0;
  assert.equal(await t.stream("claude-dev", res), true);
  try {
    assert.equal(res.lines.filter((l) => l.type === "snapshot").length, 1);
    res.writableLength = 101;   // окно перестало читать
    await wait(150);
    assert.equal(res.lines.filter((l) => l.type === "snapshot").length, 1, "кадры не копятся");
    res.writableLength = 0;     // прочитало
    await until(() => /четыре/.test(res.lines.at(-1).data), "свежий кадр");
  } finally { res.handlers.close(); }
  const snaps = res.lines.filter((l) => l.type === "snapshot");
  assert.ok(snaps.length >= 2, "после очереди — свежий кадр");
  assert.match(snaps.at(-1).data, /четыре/, "окну — последний экран");
});

test("сессия пропала — поток сообщает выход и закрывается; чужие id не доходят до tmux", async () => {
  const fake = fakeTmux();
  const t = createTmuxTerminals({ tmux: fake.tmux, frameMs: 20 });
  assert.equal(await t.stream("claude-nobody", fakeRes()), false);
  assert.equal(await t.stream("../x", fakeRes()), false);
  assert.ok(!fake.calls.some((a) => a.join(" ").includes("..")), "чужой id до tmux не дошёл");
  const res = fakeRes();
  await t.stream("claude-dev", res);
  await wait(50);
  assert.equal(res.writableEnded, false, "пока сессия есть — поток живёт");
  fake.sessions.splice(0);
  await until(() => res.writableEnded, "конец потока");
  assert.equal(res.lines.at(-1).type, "exit");
  assert.equal(res.writableEnded, true);
});

test("ввод — байтами (send-keys -H), размер — resize-window в пределах; без сессии — ошибка", async () => {
  const fake = fakeTmux();
  const t = createTmuxTerminals({ tmux: fake.tmux });
  await t.input("claude-dev", "я\r");
  assert.deepEqual(fake.calls.at(-1), ["send-keys", "-t", "=agent-dev:", "-H", ...hexKeys("я\r")]);
  assert.deepEqual(hexKeys("я\r"), ["d1", "8f", "0d"]);
  await t.resize("claude-dev", 90, 45);
  assert.deepEqual(fake.calls.at(-1), ["resize-window", "-t", "=agent-dev", "-x", "90", "-y", "45"]);
  await t.resize("claude-dev", 90, 12);
  assert.deepEqual(fake.calls.at(-1), ["resize-window", "-t", "=agent-dev", "-x", "90", "-y", "40"], "ниже 40 строк — 40, как у держателя (CONSOLE_MIN_ROWS)");
  const before = fake.calls.length;
  await t.resize("claude-dev", 5, 5);
  assert.equal(fake.calls.filter((a) => a[0] === "resize-window").length, 2, "вне пределов — не применяется");
  assert.ok(fake.calls.length > before);
  await assert.rejects(t.input("claude-nobody", "a"), (e) => e.code === "ENOTERM");
  await assert.rejects(t.input("claude-dev", "x".repeat(20_000)), (e) => e.code === "ETOOLONG");
});

test("длинная вставка — несколькими send-keys по порядку: команда tmux не длиннее 16 КБ", async () => {
  const { SEND_BATCH } = await import("../web-panel/terminals-tmux.mjs");
  const fake = fakeTmux();
  const t = createTmuxTerminals({ tmux: fake.tmux });
  const text = "я".repeat(1500);   // 3000 байт
  await t.input("claude-dev", text);
  const sends = fake.calls.filter((a) => a[0] === "send-keys");
  assert.equal(sends.length, Math.ceil(3000 / SEND_BATCH));
  assert.deepEqual(sends.flatMap((a) => a.slice(4)), hexKeys(text));
});

test("окно ушло, пока проверяли сессию, — опрос tmux не запускается", async () => {
  const fake = fakeTmux();
  const t = createTmuxTerminals({ tmux: fake.tmux, frameMs: 10 });
  const res = fakeRes();
  res.destroyed = true;
  assert.equal(await t.stream("claude-dev", res), true);
  await wait(50);
  assert.equal(fake.shots(), 0);
});

test("вход в Claude (сессия login-claude) — первой вкладкой, с подписью на языке панели", async () => {
  const fake = fakeTmux({ sessions: ["agent-dev", "login-claude"] });
  const t = createTmuxTerminals({ tmux: fake.tmux, env: { ...process.env, AGENT_CONSOLE_LANG: "ru" } });
  const list = await t.list();
  assert.deepEqual(list.map((x) => x.id), ["login-claude", "claude-dev"]);
  assert.ok(list[0].title && list[0].title !== "registry.accounts.claude_tab", "подпись из словаря");
  await t.input("login-claude", "\r");
  assert.deepEqual(fake.calls.at(-1).slice(0, 3), ["send-keys", "-t", "=login-claude:"]);
});

/** Часы — подставные: step(ms) идёт по 50 мс и даёт дойти ответам tmux. */
function mockClock(t) {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  return async (ms) => { for (let at = 0; at < ms; at += 50) { t.mock.timers.tick(50); await new Promise((done) => setImmediate(done)); } };
}

test("темп: снимок — один запуск tmux; экран прежний 2 с — раз в секунду; ввод, размер и перемена экрана возвращают частый", async (t) => {
  const step = mockClock(t);
  const fake = fakeTmux({ screens: ["один\n"] });
  const terminals = createTmuxTerminals({ tmux: fake.tmux });
  const res = fakeRes();
  await terminals.stream("claude-dev", res);
  const during = async (ms) => { const before = fake.calls.length; await step(ms); return fake.calls.length - before; };
  try {
    assert.equal(await during(QUIET_FRAMES * FRAME_MS), QUIET_FRAMES, "один запуск на снимок");
    assert.equal(await during(10 * IDLE_FRAME_MS), 10, "в покое — раз в секунду");
    for (const act of [() => terminals.input("claude-dev", "a"), () => terminals.resize("claude-dev", 90, 45)]) {
      await act();
      assert.equal(await during(4 * FRAME_MS), 4, "после действия — снова часто");
      await step(QUIET_FRAMES * FRAME_MS + IDLE_FRAME_MS);
    }
    // Быстрый набор кадров не откладывает: между нажатиями меньше, чем между снимками.
    const shots = fake.shots();
    for (let i = 0; i < 20; i++) { await terminals.input("claude-dev", "a"); await step(50); }
    assert.ok(fake.shots() - shots >= 3, `снимков за секунду набора: ${fake.shots() - shots}`);
    await step(QUIET_FRAMES * FRAME_MS + IDLE_FRAME_MS);
    fake.screens.splice(0, 1, "два\n");
    await step(IDLE_FRAME_MS);
    assert.match(res.lines.filter((l) => l.type === "snapshot").at(-1).data, /два/);
    assert.equal(await during(4 * FRAME_MS), 4, "экран сменился — снова часто");
  } finally { res.handlers.close(); }
  assert.equal(await during(5000), 0, "окно ушло — tmux не запускается");
});

test("отставшее окно tmux не занимает: пока очередь не разойдётся, снимков нет", async (t) => {
  const step = mockClock(t);
  const fake = fakeTmux();
  const terminals = createTmuxTerminals({ tmux: fake.tmux, backlogLimit: 100 });
  const res = fakeRes();
  await terminals.stream("claude-dev", res);
  res.writableLength = 101;
  await step(3000);
  assert.equal(fake.shots(), 1);
  res.writableLength = 0;
  await step(FRAME_MS);
  assert.equal(fake.shots(), 2);
  res.handlers.close();
});

test(`потоков не больше ${MAX_STREAMS}; место освобождает закрытие соединения, а консоль, которой нет, его не занимает`, async () => {
  const fake = fakeTmux();
  const terminals = createTmuxTerminals({ tmux: fake.tmux });
  const open = [];
  const stream = async () => { const res = fakeRes(); await terminals.stream("claude-dev", res); open.push(res); };
  try {
    for (let i = 0; i < 3; i++) assert.equal(await terminals.stream("claude-nobody", fakeRes()), false);
    const gone = fakeRes();
    gone.destroyed = true;
    assert.equal(await terminals.stream("claude-dev", gone), true);
    await Promise.all(Array.from({ length: MAX_STREAMS }, stream));
    await assert.rejects(stream(), (error) => error.code === "EBUSYTERM");
    const closed = open.pop();
    closed.handlers.close();
    closed.handlers.close();
    await stream();
    await assert.rejects(stream(), (error) => error.code === "EBUSYTERM");
  } finally { for (const res of open) res.handlers.close(); }
});

const realTmux = tmuxConsoles() ? createConsoles() : null;
test("настоящий tmux: экран, курсор и размер — одним запуском", { skip: !realTmux?.available() && "нет tmux", timeout: 60_000 }, async () => {
  const id = `frame-${process.pid}`;
  const res = fakeRes();
  const terminals = createTmuxTerminals();
  realTmux.start(`agent-${id}`, { cwd: process.cwd(), command: [process.execPath, "-e", "process.stdout.write('first\\r\\nsecond'); setInterval(() => {}, 1000)"] });
  try {
    assert.equal(await terminals.stream(`claude-${id}`, res), true);
    const last = () => res.lines.filter((l) => l.type === "snapshot").at(-1);
    await until(() => /second/.test(last()?.data ?? ""), "вывод программы");
    assert.match(last().data, /^\x1b\[H\x1b\[2Jfirst\r\nsecond/, "первая строка экрана — не строка курсора");
    assert.match(last().data, /\x1b\[2;7H$/, "курсор — после «second»");
    assert.ok(last().cols >= 20 && last().rows >= 5, `${last().cols}x${last().rows}`);
  } finally {
    res.handlers.close?.();
    realTmux.stop(`agent-${id}`);
  }
});
