// Консоли агентов в окне Liver на Linux и macOS: tmux-сессии `agent-<id>` сервера liver.
// tmux подменён: проверяются команды, кадры и разбор, а не сам tmux.

import assert from "node:assert/strict";
import { test } from "node:test";

import { createTmuxTerminals, frame, hexKeys } from "../web-panel/terminals-tmux.mjs";

function fakeTmux({ sessions = ["agent-dev", "other", "agent-x-2"], screens = ["первый\nэкран\n"] } = {}) {
  const calls = [];
  let shot = 0;
  const tmux = async (args) => {
    calls.push(args);
    const [cmd] = args;
    if (cmd === "list-sessions") return sessions.join("\n") + "\n";
    if (cmd === "has-session") { if (!sessions.includes(args[2].slice(1))) throw new Error("no session"); return ""; }
    if (cmd === "capture-pane") {
      if (!sessions.includes(args.at(-1).slice(1, -1))) throw new Error("no session");
      return screens[Math.min(shot++, screens.length - 1)];
    }
    if (cmd === "display-message") return "3,1,100,30\n";
    return "";
  };
  return { tmux, calls, sessions };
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
  await wait(120);
  res.handlers.close();
  const snaps = res.lines.filter((l) => l.type === "snapshot");
  assert.deepEqual(snaps.map((s) => s.data.includes("один") ? "один" : "два"), ["один", "два"], "одинаковый кадр не повторяется");
  assert.equal(snaps[0].cols, 100);
  assert.equal(res.headers["Cache-Control"], "no-store");
  assert.ok(fake.calls.some((a) => a[0] === "capture-pane" && a.includes("=agent-dev:")), "точное имя сессии");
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
    await wait(150);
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
  await wait(80);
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
  assert.equal(fake.calls.filter((a) => a[0] === "capture-pane").length, 0);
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
