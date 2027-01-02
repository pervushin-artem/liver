// Держатель консоли агента (console-host): взаимная проверка канала, снимок экрана и поток,
// ввод и размер, выход агента. Псевдоконсоль и невидимый терминал подменены — тест идёт на
// любой системе; настоящий node-pty проверяется, если его библиотеки установлены.

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { killAndWait, pidGone, removeTestDir } from "./helpers/cleanup.mjs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { inputFiles } from "../console-core/console-line.mjs";
import { connectHolder, readHolderStatus } from "../console-core/holder-client.mjs";
import { createHolder, STATUS_FILE } from "../console-host/holder.mjs";
import { CONSOLE_MIN_ROWS, consoleSize, lineReader, send } from "../console-core/holder-protocol.mjs";
import { newNonce, sign } from "../console-core/signature.mjs";
import { loadRuntime, pruneRuntimes, runtimeDir, runtimeName, runtimeReady } from "../console-host/runtime.mjs";
import { windowsProgram } from "../console-core/platform/exec-search.mjs";
import { conptyUnicode } from "../console-core/console-width.mjs";
import { START_SLACK_MS, processStartedAt } from "../console-core/platform/process-start.mjs";
import { runInNewContext } from "node:vm";

function fakeRuntime() {
  const spawned = [];
  const pty = {
    spawn(file, args, options) {
      const events = new EventEmitter();
      const child = {
        file, args, options, pid: 4242, written: [], sizes: [], killed: false,
        onData: (fn) => events.on("data", fn), onExit: (fn) => events.on("exit", fn),
        write(data) { child.written.push(data); }, resize(c, r) { child.sizes.push([c, r]); },
        kill() { child.killed = true; events.emit("exit", { exitCode: 0 }); },
        emit: (data) => events.emit("data", data), exit: (code) => events.emit("exit", { exitCode: code }),
      };
      spawned.push(child);
      return child;
    },
  };
  // Как настоящий @xterm/headless: вывод разбирается позже, колбэк write — когда разобран.
  class Terminal {
    constructor({ cols, rows }) {
      this.cols = cols; this.rows = rows; this.text = "";
      this.unicode = { versions: ["6"], activeVersion: "6", register(provider) { this.versions.push(provider.version); } };
    }
    loadAddon(addon) { addon.term = this; }
    write(data, done) { setTimeout(() => { this.text += data; done?.(); }, Terminal.parseMs); }
    resize(c, r) { this.cols = c; this.rows = r; }
    dispose() {}
  }
  Terminal.parseMs = 0;
  class SerializeAddon { serialize() { return `SNAP:${this.term.text}`; } }
  return { spawned, runtime: { pty, headless: { Terminal }, serialize: { SerializeAddon } } };
}

const spec = { file: "powershell.exe", args: ["-File", "launch.ps1", "-AgentId", "a"], cwd: tmpdir(), env: { X: "1" }, title: "Агент A" };

async function withHolder(fn, { parseMs = 0, backlogLimit, isAlive, startedAtOf } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "ac-holder-"));
  const fake = fakeRuntime();
  fake.runtime.headless.Terminal.parseMs = parseMs;
  const exits = [];
  const holder = createHolder({ agentId: "a", statusDir: dir, spec, runtime: fake.runtime, backlogLimit, isAlive, startedAtOf, onExit: (code) => exits.push(code) });
  await holder.ready;
  try { await fn({ holder, dir, child: fake.spawned[0], exits }); } finally { holder.close(); removeTestDir(dir); }
}

const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));

test("держатель запускает ровно то, что дал вызывающий, и пишет файл состояния с каналом и ключом", async () => {
  await withHolder(async ({ dir, child }) => {
    assert.equal(child.file, "powershell.exe");
    assert.deepEqual(child.args, spec.args);
    assert.deepEqual(child.options.env, { X: "1" });
    const status = readHolderStatus(join(dir, STATUS_FILE));
    assert.equal(status.agentId, "a");
    assert.equal(status.childPid, 4242);
    assert.match(status.pipe, /liver-console-/);
    assert.ok(status.key.length >= 40);
  });
});

test("клиент с ключом: снимок, затем поток вывода; ввод и размер доходят до консоли", async () => {
  await withHolder(async ({ dir, child }) => {
    child.emit("до подписки ");
    const client = await connectHolder(readHolderStatus(join(dir, STATUS_FILE)));
    assert.equal(client.info.title, "Агент A");
    const got = [];
    client.on("snapshot", (m) => got.push(["snap", m.data])).on("out", (m) => got.push(["out", Buffer.from(m.data, "base64").toString("utf8")]));
    client.subscribe();
    await tick();
    child.emit("после");
    client.write("привет\r");
    client.resize(100, 40);
    client.resize(5, 5); // вне пределов — не применяется
    await tick();
    assert.deepEqual(got, [["snap", "SNAP:до подписки "], ["out", "после"]]);
    assert.deepEqual(child.written, ["привет\r"]);
    assert.deepEqual(child.sizes, [[100, 40]]);
    client.close();
  });
});

test("ввод службы: строки по одной и целиком, квитанцию пишет держатель, одна строка — один раз", async () => {
  const live = new Set([501]);
  await withHolder(async ({ dir, child }) => {
    const status = readHolderStatus(join(dir, STATUS_FILE));
    const a = await connectHolder(status), b = await connectHolder(status);
    assert.equal(a.info.typing, true);
    const limits = { timeoutMs: 20_000 };
    const ask = (key, text, more = {}) => ({ pid: 501, text, receipt: inputFiles(dir, key).receipt, notAfter: "", ...more });
    const [one, two, same] = await Promise.all([a.type(ask("k1", "раз\nдва"), limits), b.type(ask("k2", "!три"), limits), a.type(ask("k1", "раз\nдва"), limits)]);
    assert.deepEqual([one, two, same].map((answer) => answer.result), ["typed", "typed", "typed"]);
    const inputs = child.written.join("").split("\r").sort();
    assert.deepEqual(inputs, ["", "\u0015Панель: !три", "\u0015раз два"], "строки не смешались, повтор узнан по квитанции");
    assert.ok(existsSync(inputFiles(dir, "k1").receipt) && existsSync(inputFiles(dir, "k2").receipt));
    child.written.length = 0;
    for (const bad of [{ receipt: join(dir, "чужой.txt") }, { text: 7 }, { text: "x".repeat(70_000) }, { notAfter: "2020-01-01T00:00:00Z" }, { pid: 502 }]) {
      const { result, problem } = await a.type(ask("k3", "x", bad), limits);
      assert.deepEqual([result, Boolean(problem)], ["failed", true], JSON.stringify(bad).slice(0, 80));
    }
    assert.deepEqual(child.written, []);
    // Агент вышел, пока строка печаталась: Enter не нажат, квитанции нет.
    const late = a.type(ask("k4", "поздно"), limits);
    await tick(300);
    live.clear();
    assert.equal((await late).result, "failed");
    assert.ok(!child.written.includes("\r") && !existsSync(inputFiles(dir, "k4").receipt));
    // Держатель ушёл, не ответив: что успело напечататься, неизвестно.
    live.add(501);
    const lost = b.type(ask("k5", "x"), limits);
    await tick(100);
    child.exit(0);
    assert.notEqual((await lost).result, "typed");
    assert.equal((await b.type(ask("k6", "x"), limits)).result, "failed", "канал закрыт");
    a.close();
  }, { isAlive: (pid) => live.has(pid) });
});

test("ввод службы: перед печатью держатель сверяет время запуска процесса и спрашивает, простаивает ли агент", async () => {
  const seen = [];
  await withHolder(async ({ dir, child }) => {
    const client = await connectHolder(readHolderStatus(join(dir, STATUS_FILE)));
    let n = 0;
    const type = async (startedAt, ready) => (await client.type({ pid: 501, startedAt, text: "x", receipt: inputFiles(dir, `k${n++}`).receipt, notAfter: "" }, { timeoutMs: 20_000, ready })).result;
    assert.equal(await type(5_000), "failed", "номер достался другому");
    assert.equal(await type(-1), "failed");
    assert.equal(await type(100_000, () => false), "failed", "агент уже занят");
    assert.equal(await type(100_000, () => { throw new Error("не узнать"); }), "failed");
    assert.deepEqual(child.written, []);
    assert.equal(await type(101_900, async () => { seen.push([...child.written]); return true; }), "typed");
    assert.deepEqual(seen, [[]], "спросил до печати");
    // Очередь: второй ввод спрашивают после того, как первый допечатан.
    const order = [];
    await Promise.all(["a", "b"].map((name) => type(0, () => { order.push(name, child.written.filter((x) => x === "\r").length); return true; })));
    assert.deepEqual(order, ["a", 1, "b", 2]);
    // Служба ушла, не ответив, — не печатается, и держатель её не ждёт.
    const other = await connectHolder(readHolderStatus(join(dir, STATUS_FILE)));
    child.written.length = 0;
    const lost = other.type({ pid: 501, startedAt: 0, text: "y", receipt: inputFiles(dir, "gone").receipt, notAfter: "" }, { timeoutMs: 20_000, ready: () => { other.close(); return new Promise(() => {}); } });
    assert.notEqual((await lost).result, "typed");
    assert.equal(await type(0, () => true), "typed");
    assert.deepEqual(child.written, ["\u0015", "x", "\r"]);
    client.close();
  }, { isAlive: () => true, startedAtOf: async () => 100_000 });
});

test("ввод службы: срок один на очередь, время запуска и вопрос — настал, и отказ приходит сразу, а строка не печатается", async () => {
  let answer = null; // чем система ответит о времени запуска: пока молчит
  await withHolder(async ({ dir, child }) => {
    const client = await connectHolder(readHolderStatus(join(dir, STATUS_FILE)));
    const asked = [];
    const type = (key, startedAt, ms) => client.type({ pid: 501, startedAt, text: key, receipt: inputFiles(dir, key).receipt, notAfter: new Date(Date.now() + ms).toISOString() },
      { timeoutMs: 5_000, ready: () => { asked.push(key); return true; } });
    const slow = type("slow", 100_000, 1_500);  // держит очередь молчанием системы
    await tick();
    const queued = await type("queued", 0, 200);
    assert.deepEqual([queued.result, /too late/.test(queued.problem)], ["failed", true], "срок настал в очереди");
    assert.equal(typeof answer, "function", "первый ещё ждёт");
    const { result, problem } = await slow;
    assert.deepEqual([result, /too late/.test(problem)], ["failed", true], "система молчит дольше срока");
    answer(100_000);
    await tick();
    assert.deepEqual([child.written, asked], [[], []], "опоздавшее не печатается, и службу о нём не спрашивают");
    assert.equal((await type("next", 0, 10_000)).result, "typed", "очередь свободна");
    client.close();
  }, { isAlive: () => true, startedAtOf: () => new Promise((done) => { answer = done; }) });
});

test("ввод человека, пока печатает служба, ждёт её Enter и приходит следом по порядку; Ctrl+C не теряется", async () => {
  const live = new Set([501]);
  await withHolder(async ({ dir, child }) => {
    const client = await connectHolder(readHolderStatus(join(dir, STATUS_FILE)));
    const during = async (key, act) => {
      child.written.length = 0;
      const done = client.type({ pid: 501, text: "строка", receipt: inputFiles(dir, key).receipt, notAfter: "" }, { timeoutMs: 20_000 });
      for (let i = 0; i < 200 && !child.written.includes("строка"); i++) await tick(10);
      act();
      return (await done).result;
    };
    assert.equal(await during("k1", () => { for (const x of ["\u0003", "а", "б", "\r"]) client.write(x); }), "typed");
    assert.deepEqual(child.written, ["\u0015", "строка", "\r", "\u0003", "а", "б", "\r"]);
    const big = "z".repeat(60_000);
    assert.equal(await during("k2", () => { for (let i = 0; i < 6; i++) client.write(big); client.write("\u0003"); client.write("мимо"); }), "typed");
    assert.deepEqual(child.written.slice(3).map((x) => (x === big ? "big" : x)), ["big", "big", "big", "big", "\u0003"], "сверх предела — только Ctrl+C");
    client.write("сразу");
    await tick(60);
    assert.equal(child.written.at(-1), "сразу");
    assert.equal(await during("k3", () => { client.write("в"); live.clear(); }), "failed");
    assert.deepEqual(child.written, ["\u0015", "строка", "\u0015", "в"], "отказ: недобранное стёрто, набранное человеком отдано");
    client.close();
  }, { isAlive: (pid) => live.has(pid) });
});

test("время запуска процесса — вопросом системе; процесса нет — неизвестно", async () => {
  const own = Date.now() - process.uptime() * 1000;
  const at = await processStartedAt(process.pid);
  assert.ok(Math.abs(at - own) <= START_SLACK_MS, `${at} ${own}`);
  for (const pid of [0, -1, "1", 2 ** 30]) assert.equal(await processStartedAt(pid), null, String(pid));
});

test("размер: ниже 40 строк — 40, тот же размер — ничего, новый узнают все зрители", async () => {
  assert.equal(CONSOLE_MIN_ROWS, 40);
  assert.deepEqual(consoleSize(100, 12), { cols: 100, rows: 40 });
  assert.deepEqual(consoleSize(100, 55), { cols: 100, rows: 55 });
  for (const [c, r] of [[5, 40], [600, 40], [100, 2], [100, 300], ["x", 40]]) assert.equal(consoleSize(c, r), null, `${c}x${r}`);
  await withHolder(async ({ dir, child }) => {
    assert.deepEqual([child.options.cols, child.options.rows], [120, CONSOLE_MIN_ROWS], "агент запускается в консоли той же высоты");
    const status = readHolderStatus(join(dir, STATUS_FILE));
    const a = await connectHolder(status), b = await connectHolder(status);
    const sizes = { a: [], b: [] };
    a.on("size", (m) => sizes.a.push([m.cols, m.rows]));
    b.on("size", (m) => sizes.b.push([m.cols, m.rows]));
    a.subscribe(); b.subscribe();
    await tick();
    // Окна — по очереди: порядок между разными каналами не задан.
    a.resize(100, 10);    // «Пониже»
    a.resize(100, 20);    // «Половина» — та же консоль 100x40: программа сигнала не получает
    await tick();
    b.resize(100, 52);    // другое окно, «Весь экран»
    b.resize(100, 52);
    await tick();
    assert.deepEqual(child.sizes, [[100, 40], [100, 52]]);
    assert.deepEqual(sizes.a, [[100, 40], [100, 52]], "окно видит и размер, заданный другим окном");
    assert.deepEqual(sizes.b, sizes.a);
    a.close(); b.close();
  });
});

// Опыт с настоящим невидимым терминалом держателя (@xterm/headless): программа рисует, как
// Ink в Claude Code, — стирает свою нижнюю часть строками вверх (eraseLines) и пишет заново.
// Часть выше экрана стереть нельзя: в низкой консоли каждая перерисовка оставляла в
// прокрутке ещё одну копию сообщения из очереди («сообщение показано 3–4 раза»).
const headless = runtimeReady() ? loadRuntime() : null;
async function inkSession({ rows, resizes = [], frames = 20 }) {
  const dir = mkdtempSync(join(tmpdir(), "ac-holder-"));
  const fake = fakeRuntime();
  const runtime = { pty: fake.runtime.pty, headless: headless.headless, serialize: headless.serialize };
  const holder = createHolder({ agentId: "ink", statusDir: dir, spec, runtime, cols: 80, rows });
  await holder.ready;
  const child = fake.spawned[0];
  const history = Array.from({ length: 30 }, (_, i) => `ход ${i}: готово\r\n`).join("");
  const block = (k) => ["", "> ВХОДЯЩЕЕ-ИЗ-TELEGRAM привет", "  ⎿ Waiting…", "", `${"⠋⠙⠹⠸"[k % 4]} Работаю… (${k}s)`, "",
    "╭──────────────╮", "│ >            │", "╰──────────────╯", "  ? for shortcuts", "", "  ☐ задача 1", "  ☐ задача 2"];
  const eraseLines = (n) => (n ? `${"\x1b[2K\x1b[1A".repeat(n - 1)}\x1b[2K\x1b[G` : "");
  let previous = 0;
  const draw = (k) => { child.emit(eraseLines(previous) + block(k).join("\r\n") + "\r\n"); previous = block(k).length + 1; };
  const client = await connectHolder(readHolderStatus(join(dir, STATUS_FILE)));
  try {
    child.emit(history);
    for (let k = 0; k < frames; k++) draw(k);
    // Смена размера — сигнал программе; Claude Code тогда рисует экран заново целиком.
    let seen = child.sizes.length;
    for (const r of resizes) {
      client.resize(80, r);
      await tick();
      if (child.sizes.length > seen) { seen = child.sizes.length; child.emit(`\x1b[2J\x1b[H${history}`); previous = 0; draw(0); }
    }
    const snap = await new Promise((r) => { client.on("snapshot", r); client.subscribe(); });
    return { copies: snap.data.split("ВХОДЯЩЕЕ-ИЗ-TELEGRAM").length - 1, rows: snap.rows, sizes: child.sizes };
  } finally { client.close(); holder.close(); removeTestDir(dir); }
}

test("опыт: в консоли ниже нижней части Claude Code сообщение копится в прокрутке; от 40 строк — одно", { skip: !headless && "библиотеки консолей не установлены" }, async () => {
  const low = await inkSession({ rows: 10 });
  assert.ok(low.copies >= 10, `причина воспроизводится: 10 строк — ${low.copies} копий`);
  assert.equal((await inkSession({ rows: CONSOLE_MIN_ROWS })).copies, 1);
  // Ящик просит 10, 20, потом весь экран (52) и снова 10: консоль не опускается ниже 40,
  // «Пониже» и «Половина» — один размер, программа перерисовывает только на настоящую смену.
  const dock = await inkSession({ rows: CONSOLE_MIN_ROWS, resizes: [10, 20, 52, 10] });
  assert.deepEqual(dock.sizes, [[80, 52], [80, 40]], "консоль и так 80x40: «Пониже» и «Половина» её не трогают");
  assert.equal(dock.copies, 1);
  assert.equal(dock.rows, 40);
});

// Ширина знаков как у ConPTY (console-core/console-width.mjs). Правило окна — то же, что у
// держателя: страница получает таблицу со снимком и считает по AgentDash.consoleUnicode.
function pageDash() {
  const sandbox = {};
  sandbox.globalThis = sandbox;
  sandbox.Intl = Intl;
  runInNewContext(readFileSync(new URL("../web-panel/public/dash.js", import.meta.url), "utf8"), sandbox, { filename: "dash.js" });
  runInNewContext(readFileSync(new URL("../web-panel/public/dash-agent.js", import.meta.url), "utf8"), sandbox, { filename: "dash-agent.js" });
  return sandbox.AgentDash;
}
const cells = (provider, text) => [...text].reduce((sum, ch) => sum + provider.wcwidth(ch.codePointAt(0)), 0);

test("ширина знаков как у ConPTY: эмодзи — 2 клетки, знаки нулевой ширины — по клетке, склейки нет; окно считает так же", () => {
  const { table, provider } = conptyUnicode();
  assert.match(table.version, /^liver-conpty-[0-9a-f]{12}$/);
  let last = 0x9f;
  for (const [from, to] of table.wide) {
    assert.ok(Number.isInteger(from) && Number.isInteger(to) && from > last && to >= from && to <= 0x10ffff, `диапазоны по возрастанию, без перекрытий: ${from}-${to}`);
    last = to;
  }
  // Замер с настоящей ConPTY (console-host/measure-widths.mjs).
  for (const [text, width] of [["a", 1], ["я", 1], ["中", 2], ["🔥", 2], ["✅", 2], ["👍", 2], ["❤", 1], ["❤️", 2], ["👍🏽", 4], ["🇷🇺", 4], ["👨‍👩‍👧", 8], ["1️⃣", 3], ["е\u0301", 2], ["⎿", 1], ["❯", 1], ["✻", 1], ["─", 1], ["…", 1]]) {
    assert.equal(cells(provider, text), width, `${text}: ${width}`);
  }
  for (const cp of [0x41, 0x301, 0x200d, 0xfe0f, 0x1f525, 0x4e2d]) assert.equal(provider.charProperties(cp, 0b110) & 1, 0, "знак ни с чем не склеивается");
  assert.equal(provider.charProperties(0x1f525, 0) >> 1 & 3, 2);
  // Окно: та же таблица со снимка — тот же ответ на весь Юникод.
  const page = pageDash().consoleUnicode(JSON.parse(JSON.stringify(table)));
  assert.equal(page.version, table.version);
  for (let cp = 0; cp <= 0x10ffff; cp++) {
    if (page.wcwidth(cp) !== provider.wcwidth(cp) || page.charProperties(cp, 0) !== provider.charProperties(cp, 0)) assert.fail(`U+${cp.toString(16)}: окно и держатель считают по-разному`);
  }
  // Без таблицы (tmux, держатель прежней версии) и с чужим именем набора — обычная ширина xterm.js.
  const dash = pageDash();
  for (const bad of [undefined, null, {}, { version: table.version }, { version: "6", wide: [] }, { version: "11", wide: table.wide }, { version: table.version, wide: [[5]] }, { version: table.version, wide: [[10, 20], [15, 30]] }, { version: table.version, wide: [[1, "x"]] }, { version: table.version, wide: [[0, 0x110000]] }]) assert.equal(dash.consoleUnicode(bad), null, JSON.stringify(bad));
});

test("держатель считает ширину по таблице ConPTY и отдаёт её окну со снимком", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ac-holder-"));
  const fake = fakeRuntime();
  let screen = null;
  class Watched extends fake.runtime.headless.Terminal { constructor(o) { super(o); screen = this; } }
  fake.runtime.headless.Terminal = Watched;
  const holder = createHolder({ agentId: "a", statusDir: dir, spec, runtime: fake.runtime });
  try {
    await holder.ready;
    const { table } = conptyUnicode();
    assert.equal(screen.unicode.activeVersion, table.version);
    assert.ok(screen.unicode.versions.includes(table.version));
    const client = await connectHolder(readHolderStatus(join(dir, STATUS_FILE)));
    const snap = await new Promise((r) => { client.on("snapshot", r); client.subscribe(); });
    assert.deepEqual(snap.unicode, table);
    client.close();
  } finally { holder.close(); removeTestDir(dir); }
});

// Опыт на записи настоящего вывода ConPTY: Claude Code 2.1.358 в консоли 60x40, ответ с эмодзи,
// во время хода — сообщение в очереди с эмодзи (tests/fixtures/conpty-claude-queued.json).
// Вывод идёт через держателя (невидимый терминал) в окно (снимок и поток) — как в работе.
// На экране слова ответа w0…w399 идут подряд, каждое один раз. Если терминал считает ширину
// эмодзи иначе, чем ConPTY (Юникод 6 xterm.js — 1 клетка), строки съезжают, и на экране
// остаются куски прежних кадров: слова рвутся и повторяются.
async function replayConpty({ widths }) {
  const fixture = JSON.parse(readFileSync(new URL("./fixtures/conpty-claude-queued.json", import.meta.url), "utf8"));
  const dir = mkdtempSync(join(tmpdir(), "ac-holder-"));
  const fake = fakeRuntime();
  const runtime = { pty: fake.runtime.pty, headless: headless.headless, serialize: headless.serialize };
  const holder = createHolder({ agentId: "w", statusDir: dir, spec, runtime, cols: fixture.cols, rows: fixture.rows });
  await holder.ready;
  const child = fake.spawned[0];
  const client = await connectHolder(readHolderStatus(join(dir, STATUS_FILE)));
  const page = new headless.headless.Terminal({ cols: fixture.cols, rows: fixture.rows, scrollback: 5000, allowProposedApi: true });
  try {
    let half = Math.floor(fixture.data.length / 2);
    while (/[\udc00-\udfff]/.test(fixture.data[half])) half++;   // не посреди суррогатной пары
    child.emit(fixture.data.slice(0, half));
    // Окно открылось посреди хода: снимок, затем поток — как terminals.js.
    const snap = await new Promise((r) => { client.on("snapshot", r); client.subscribe(); });
    const provider = widths ? pageDash().consoleUnicode(snap.unicode) : null;
    if (provider) { page.unicode.register(provider); page.unicode.activeVersion = provider.version; }
    const written = [new Promise((r) => page.write(snap.data, r))];
    const rest = fixture.data.slice(half);
    let received = 0;
    client.on("out", (m) => { const text = Buffer.from(m.data, "base64").toString("utf8"); received += text.length; written.push(new Promise((r) => page.write(text, r))); });
    child.emit(rest);
    for (let i = 0; i < 1000 && received < rest.length; i++) await tick();
    assert.equal(received, rest.length, "окно получило весь вывод");
    await Promise.all(written);
    const b = page.buffer.active;
    const lines = Array.from({ length: page.rows }, (_, i) => b.getLine(b.viewportY + i).translateToString(true));
    const words = lines.join("\n").match(/\bw\d+/g).map((w) => Number(w.slice(1)));
    return { lines, words, message: lines.join("\n").split("INCOMINGTG").length - 1 };
  } finally { client.close(); holder.close(); page.dispose(); removeTestDir(dir); }
}
const inOrder = (words) => words.every((w, i) => i === 0 || w === words[i - 1] + 1);

test("опыт: вывод ConPTY с эмодзи — окно с шириной ConPTY показывает экран как есть, с Юникодом 6 — обрывки кадров", { skip: !headless && "библиотеки консолей не установлены" }, async () => {
  const plain = await replayConpty({ widths: false });
  assert.ok(!inOrder(plain.words), `причина воспроизводится: слова ответа рвутся и повторяются (${plain.words.join(" ")})`);
  const fixed = await replayConpty({ widths: true });
  assert.ok(inOrder(fixed.words), `слова подряд, каждое один раз: ${fixed.words.join(" ")}`);
  assert.equal(fixed.message, 1, "сообщение из очереди — одно");
  const at = fixed.lines.findIndex((l) => l.includes("INCOMINGTG"));
  assert.match(fixed.lines[at + 1], /^ {2}\S/, "перенос сообщения — своей строкой с отступом, а не хвостом прежнего кадра");
});

// Таблица снята с ConPTY этой версии Windows; другая версия могла бы считать иначе — тогда
// консоль в окне снова рассыпалась бы. Сверка с настоящей ConPTY — на Windows с библиотеками.
test("настоящая ConPTY считает ширину знаков по таблице", { skip: (process.platform !== "win32" || !headless) && "только Windows с библиотеками консолей" }, async () => {
  const { measure } = await import("../console-host/measure-widths.mjs");
  const { provider } = conptyUnicode();
  const samples = ["a", "я", "中", "🔥", "✅", "👍", "❤", "❤️", "⚠️", "👍🏽", "🇷🇺", "👨‍👩‍👧", "1️⃣", "е\u0301", "⎿", "❯", "✻", "─", "…", "·", "→", "🫨"];
  const widths = await measure(samples);
  assert.deepEqual(Object.fromEntries(samples.map((t, i) => [t, widths[i]])), Object.fromEntries(samples.map((t) => [t, cells(provider, t)])),
    "ConPTY считает иначе: заново снять таблицу (node console-host/measure-widths.mjs)");
});

test("без ключа держатель ничего не показывает и рвёт канал; подпись клиента не годится за подпись держателя", async () => {
  await withHolder(async ({ dir, child }) => {
    child.emit("секрет на экране");
    const status = readHolderStatus(join(dir, STATUS_FILE));
    const seen = [];
    await new Promise((resolve) => {
      const socket = connect(status.pipe);
      socket.on("error", () => {});
      socket.on("close", resolve);
      lineReader(socket, (m) => {
        seen.push(m.type);
        if (m.type === "hello") send(socket, { type: "auth", nonce: newNonce(), proof: sign("чужой ключ", "client", m.nonce) });
        else send(socket, { type: "subscribe" });
      });
    });
    assert.deepEqual(seen, ["hello"], "кроме приветствия — ничего");
    // Самозванец: клиент не примет держателя, чья подпись не сходится, и не отдаст свою.
    await assert.rejects(connectHolder({ ...status, key: "другой ключ" }));
    assert.deepEqual(child.written, []);
  });
});

test("агент вышел: зрители получают код, файл состояния удалён, держатель сообщает выход", async () => {
  await withHolder(async ({ dir, child, exits }) => {
    const client = await connectHolder(readHolderStatus(join(dir, STATUS_FILE)));
    const codes = [];
    client.on("exit", (m) => codes.push(m.code));
    client.subscribe();
    await tick();
    child.exit(3);
    await tick();
    assert.deepEqual(codes, [3]);
    assert.deepEqual(exits, [3]);
    assert.equal(existsSync(join(dir, STATUS_FILE)), false);
  });
});

test("файл состояния чужой версии или битый — держателя нет", () => {
  const dir = mkdtempSync(join(tmpdir(), "ac-holder-"));
  try {
    writeFileSync(join(dir, "a.json"), JSON.stringify({ protocol: 99, pipe: "x", key: "y" }));
    writeFileSync(join(dir, "b.json"), "{");
    assert.equal(readHolderStatus(join(dir, "a.json")), null);
    assert.equal(readHolderStatus(join(dir, "b.json")), null);
    assert.equal(readHolderStatus(join(dir, "нет.json")), null);
  } finally { removeTestDir(dir); }
});

test("библиотеки — в каталоге по хэшу lock-файла; прежние убираются, занятые держателями — нет", () => {
  const host = mkdtempSync(join(tmpdir(), "ac-host-"));
  try {
    writeFileSync(join(host, "package-lock.json"), "{\"v\":1}");
    const name = runtimeName(host);
    assert.match(name, /^[0-9a-f]{16}$/);
    assert.equal(runtimeDir(host), join(host, "runtime", name));
    assert.equal(runtimeReady(runtimeDir(host)), false);
    assert.throws(() => loadRuntime(runtimeDir(host)), /не установлены/);
    for (const old of ["old1", "old2", name]) mkdirSync(join(host, "runtime", old), { recursive: true });
    assert.deepEqual(pruneRuntimes({ hostDir: host, inUse: new Set(["old2"]) }), ["old1"]);
    writeFileSync(join(host, "package-lock.json"), "{\"v\":2}");
    assert.notEqual(runtimeName(host), name, "другой набор библиотек — другой каталог");
  } finally { removeTestDir(host); }
});

test("package.json держателя: точные версии, lock-файл совпадает", () => {
  const pkg = JSON.parse(readFileSync(new URL("../console-host/package.json", import.meta.url), "utf8"));
  const lock = JSON.parse(readFileSync(new URL("../console-host/package-lock.json", import.meta.url), "utf8"));
  for (const [name, version] of Object.entries(pkg.dependencies)) {
    assert.match(version, /^\d+\.\d+\.\d+$/, `${name}: точная версия`);
    assert.equal(lock.packages[`node_modules/${name}`]?.version, version, `${name}: в lock-файле та же`);
  }
});

// Настоящая псевдоконсоль — в отдельном процессе: ConPTY в node-pty держит цикл событий и
// после выхода программы, поэтому держатель завершает свой процесс сам (как и в работе).
const real = runtimeReady();
test("настоящая псевдоконсоль: снимок с кириллицей, ввод и выход", { skip: !real && "библиотеки консолей не установлены" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "ac-holder-"));
  const script = `
    import { createHolder } from ${JSON.stringify(new URL("../console-host/holder.mjs", import.meta.url).href)};
    import { loadRuntime } from ${JSON.stringify(new URL("../console-host/runtime.mjs", import.meta.url).href)};
    const command = process.platform === "win32"
      ? { file: "powershell.exe", args: ["-NoProfile", "-Command", "Write-Host привет; $x = Read-Host; Write-Host получил:$x"] }
      : { file: "/bin/sh", args: ["-c", "echo привет; read x; echo получил:$x"] };
    const holder = createHolder({ agentId: "t", statusDir: ${JSON.stringify(dir)}, spec: { ...command, cwd: ${JSON.stringify(dir)}, env: process.env }, runtime: loadRuntime(),
      onExit: (code) => setTimeout(() => process.exit(code), 100) });
    await holder.ready;
    setTimeout(() => process.exit(9), 30000);
  `;
  const { spawn } = await import("node:child_process");
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], { windowsHide: true, stdio: "ignore" });
  const exited = new Promise((r) => child.on("exit", r));
  try {
    const file = join(dir, STATUS_FILE);
    for (let i = 0; i < 100 && !readHolderStatus(file); i++) await tick(100);
    await tick(1500);
    const client = await connectHolder(readHolderStatus(file));
    const out = [];
    client.on("out", (m) => out.push(Buffer.from(m.data, "base64").toString("utf8")));
    const snap = await new Promise((r) => { client.on("snapshot", (m) => r(m.data)); client.subscribe(); });
    assert.match(snap, /привет/);
    client.write("тест\r");
    assert.equal(await exited, 0);
    assert.match(out.join(""), /получил:тест/);
  } finally { child.kill(); removeTestDir(dir); }
});

test("настоящая псевдоконсоль: ввод службы доходит одной строкой", { skip: !real && "библиотеки консолей не установлены" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "ac-holder-"));
  const reader = join(dir, "reader.mjs");
  writeFileSync(reader, `
    import { appendFileSync, writeFileSync } from "node:fs";
    process.stdin.setRawMode(true);
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => appendFileSync("out.txt", chunk));
    writeFileSync("ready.txt", "");
    setTimeout(() => process.exit(0), 60000);
  `);
  const script = `
    import { createHolder } from ${JSON.stringify(new URL("../console-host/holder.mjs", import.meta.url).href)};
    import { loadRuntime } from ${JSON.stringify(new URL("../console-host/runtime.mjs", import.meta.url).href)};
    const holder = createHolder({ agentId: "t", statusDir: ${JSON.stringify(dir)}, spec: { file: process.execPath, args: [${JSON.stringify(reader)}], cwd: ${JSON.stringify(dir)}, env: process.env }, runtime: loadRuntime(),
      onExit: (code) => setTimeout(() => process.exit(code), 100) });
    await holder.ready;
    setTimeout(() => process.exit(9), 60000);
  `;
  const { spawn } = await import("node:child_process");
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], { windowsHide: true, stdio: "ignore" });
  let program = 0;
  try {
    for (let i = 0; i < 300 && !existsSync(join(dir, "ready.txt")); i++) await tick(100);
    const status = readHolderStatus(join(dir, STATUS_FILE));
    program = status.childPid;
    const client = await connectHolder(status);
    const answer = await client.type({ pid: program, text: "привет,\nмир — 1;", receipt: inputFiles(dir, "k").receipt, notAfter: "" }, { timeoutMs: 20_000 });
    assert.equal(answer.result, "typed", answer.problem);
    const typed = () => (existsSync(join(dir, "out.txt")) ? readFileSync(join(dir, "out.txt"), "utf8") : "");
    for (let i = 0; i < 100 && !typed().includes("\r"); i++) await tick(100);
    assert.equal(typed(), "\u0015привет, мир — 1;\r");
    client.close();
  } finally {
    await killAndWait(child);
    if (program) await pidGone(program);
    removeTestDir(dir);
  }
});

test("не запустилась программа — держатель не пишет файл состояния и сообщает отказ", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ac-holder-"));
  const { runtime } = fakeRuntime();
  runtime.pty.spawn = () => { throw new Error("нет такой программы"); };
  try {
    const holder = createHolder({ agentId: "a", statusDir: dir, spec, runtime });
    await assert.rejects(holder.ready, /нет такой программы/);
    assert.equal(existsSync(join(dir, STATUS_FILE)), false);
  } finally { removeTestDir(dir); }
});

test("точка входа: команда — лаунчер этого репозитория по виду агента; чужое не принимается", async () => {
  const { parseArgs, launchSpec } = await import("../console-host/start.mjs");
  const { holderDir, launcherScript } = await import("../console-core/agent-launchers.mjs");
  assert.equal(parseArgs(["--kind", "claude"]), null);
  assert.equal(parseArgs(["--kind", "bash", "--agent", "a"]), null, "вид — только из списка");
  assert.equal(parseArgs(["--kind", "claude", "--agent", "../x"]), null, "id — только как в реестре");
  assert.equal(parseArgs(["--kind", "claude", "--agent", "A b"]), null);
  assert.equal(parseArgs(["--kind", "codex-legacy", "--agent", "relative"]), null, "каталог старой схемы — абсолютный и существующий");
  const options = parseArgs(["--kind", "claude", "--agent", "dev-1", "--title", "Разработчик"]);
  assert.deepEqual(options, { kind: "claude", agent: "dev-1", title: "Разработчик" });
  const launch = launchSpec(options, { PATH: "p", CLAUDE_CODE_ENTRYPOINT: "cli", ANTHROPIC_API_KEY: "k", MCP_TIMEOUT: "1", claudecode: "1", PSModulePath: "C:/pwsh7/Modules" });
  if (process.platform === "win32") assert.match(launch.file, /System32[\\/]WindowsPowerShell[\\/]v1\.0[\\/]powershell\.exe$/i, "Windows PowerShell — полным путём");
  else assert.equal(launch.file, windowsProgram("powershell.exe"));
  assert.deepEqual(launch.args.slice(-3), [launcherScript("claude"), "-AgentId", "dev-1"]);
  assert.deepEqual(launch.env, { PATH: "p", AGENT_CONSOLE_HOSTED: "1" }, "переменные сессии Claude и PSModulePath от PowerShell 7 вычищены, как Start-ScrubbedProcess; лаунчер знает, что он в консоли Liver");
  const legacy = parseArgs(["--kind", "codex-legacy", "--agent", tmpdir()]);
  assert.deepEqual(launchSpec(legacy).args.slice(-2), ["-AgentDir", tmpdir()]);
  const env = { AGENT_CONSOLE_HOME: join(tmpdir(), "home") };
  assert.equal(holderDir("claude", "dev-1", env), join(tmpdir(), "home", "runtime", "consoles", "claude-dev-1"));
  assert.match(holderDir("codex-legacy", tmpdir(), env), /codex-legacy-[0-9a-f]{16}$/);
});

test("на запросы программы отвечает невидимый терминал держателя — один раз, без зрителей", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ac-holder-"));
  const fake = fakeRuntime();
  class AnsweringTerminal extends fake.runtime.headless.Terminal {
    onData(fn) { this.reply = fn; }
    write(data, done) { super.write(data, done); if (data.includes("\x1b[6n")) this.reply("\x1b[1;1R"); }
  }
  fake.runtime.headless.Terminal = AnsweringTerminal;
  const holder = createHolder({ agentId: "a", statusDir: dir, spec, runtime: fake.runtime });
  try {
    await holder.ready;
    fake.spawned[0].emit("запрос\x1b[6n");
    assert.deepEqual(fake.spawned[0].written, ["\x1b[1;1R"]);
  } finally { holder.close(); removeTestDir(dir); }
});

test("ensureRuntime: на Windows ставит и убирает прежние, кроме занятых; на других системах — ничего", async () => {
  const { ensureRuntime, runtimesInUse } = await import("../console-host/runtime.mjs");
  const host = mkdtempSync(join(tmpdir(), "ac-host-"));
  const env = { AGENT_CONSOLE_HOME: join(host, "home") };
  try {
    writeFileSync(join(host, "package-lock.json"), "{}");
    for (const name of ["old", "busy"]) mkdirSync(join(host, "runtime", name), { recursive: true });
    mkdirSync(join(env.AGENT_CONSOLE_HOME, "runtime", "consoles", "claude-a"), { recursive: true });
    writeFileSync(join(env.AGENT_CONSOLE_HOME, "runtime", "consoles", "claude-a", "holder.json"), JSON.stringify({ runtime: "busy" }));
    assert.deepEqual([...runtimesInUse(env)], ["busy"]);
    let installs = 0;
    const install = async () => { installs++; return { dir: "x", installed: true }; };
    assert.deepEqual(await ensureRuntime({ env, hostDir: host, platform: "linux", install }), { supported: false });
    assert.equal(installs, 0, "на Linux консоли держит tmux");
    const result = await ensureRuntime({ env, hostDir: host, platform: "win32", install });
    assert.equal(installs, 1);
    assert.deepEqual(result.pruned, ["old"], "занятый держателем каталог остаётся");
  } finally { removeTestDir(host); }
});

test("xterm.js в странице и невидимый терминал держателя — одной версии", () => {
  const pkg = JSON.parse(readFileSync(new URL("../console-host/package.json", import.meta.url), "utf8"));
  const page = readFileSync(new URL("../web-panel/public/xterm.js", import.meta.url), "utf8");
  const vendored = /^\/\*! @xterm\/xterm (\d+\.\d+\.\d+)/.exec(page)?.[1];
  assert.equal(vendored, pkg.dependencies["@xterm/headless"], "обновили одно — обновите и другое (docs/РАЗРАБОТКА.md)");
  assert.match(page, /Permission is hereby granted, free of charge/, "текст лицензии MIT вложен");
  // 24-битные цвета (ими рисует Claude Code) xterm ставит атрибутом style, а его CSP панели
  // запрещает — цвета пропадали. Вложенная копия ставит их через CSSOM.
  assert.doesNotMatch(page, /setAttribute\("style"/, "цвет не атрибутом style");
  assert.match(page, /_addStyle\(e,t\)\{const i=t\.indexOf\(":"\);e\.style\.setProperty/);
});

test("снимок для нового зрителя — после разбора всего пришедшего; вывод за это время приходит следом", async () => {
  await withHolder(async ({ dir, child }) => {
    const client = await connectHolder(readHolderStatus(join(dir, STATUS_FILE)));
    const got = [];
    client.on("snapshot", (m) => got.push(["snap", m.data])).on("out", (m) => got.push(["out", Buffer.from(m.data, "base64").toString("utf8")]));
    child.emit("A");         // ещё не разобран, когда придёт подписка
    client.subscribe();
    await tick(15);
    child.emit("B");         // пришёл, пока снимок ждёт разбора
    await tick(200);
    assert.deepEqual(got, [["snap", "SNAP:A"], ["out", "B"]], "ничего не выпало и не повторилось");
    client.close();
  }, { parseMs: 60 });
});

test("держатель живой по файлу — только при свежем пульсе: брошенный файл с чужим pid не в счёт", async () => {
  const { holderFresh } = await import("../console-core/holder-client.mjs");
  const { utimesSync, writeFileSync } = await import("node:fs");
  const dir = mkdtempSync(join(tmpdir(), "ac-fresh-"));
  try {
    const file = join(dir, STATUS_FILE);
    writeFileSync(file, "{}");
    const yes = () => true;
    assert.equal(holderFresh(file, { pid: 1 }, { isAlive: yes }), true);
    assert.equal(holderFresh(file, { pid: 1 }, { isAlive: () => false }), false);
    const old = new Date(Date.now() - 60_000);
    utimesSync(file, old, old);
    assert.equal(holderFresh(file, { pid: 1 }, { isAlive: yes }), false, "pid жив, но держатель давно молчит");
    assert.equal(holderFresh(join(dir, "нет"), { pid: 1 }, { isAlive: yes }), false);
  } finally { removeTestDir(dir); }
});

test("держатель обновляет свой файл (пульс) и после выхода агента не пишет в закрытый терминал", async () => {
  const { PULSE_MS } = await import("../console-host/holder.mjs");
  assert.ok(PULSE_MS * 3 < 35_000, "пульс чаще, чем файл считается брошенным");
  await withHolder(async ({ child }) => {
    child.exit(0);
    child.emit("хвост после выхода");   // ConPTY так умеет — держатель не падает
    await tick();
  });
});

test("установка библиотек: вторая установка не сносит готовый каталог первой; чистка не трогает идущую установку", async () => {
  const { installRuntime, pruneRuntimes, runtimeName } = await import("../console-host/runtime.mjs");
  const { writeFileSync, mkdirSync, existsSync } = await import("node:fs");
  const host = mkdtempSync(join(tmpdir(), "ac-rt-"));
  try {
    writeFileSync(join(host, "package.json"), "{}");
    writeFileSync(join(host, "package-lock.json"), "{}");
    const dir = join(host, "runtime", runtimeName(host));
    const result = await installRuntime({
      hostDir: host, platform: "linux",
      exec: async () => { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, ".ready"), "другой процесс"); writeFileSync(join(dir, "pty.node"), "занят"); },
      selfCheck: async () => {},
    });
    assert.equal(result.installed, false);
    assert.ok(existsSync(join(dir, "pty.node")), "готовый каталог другой установки цел");
    mkdirSync(join(host, "runtime", `old.tmp-${process.pid}`), { recursive: true });
    mkdirSync(join(host, "runtime", "old.tmp-999999"), { recursive: true });
    const removed = pruneRuntimes({ hostDir: host, isAlive: (pid) => pid === process.pid });
    assert.deepEqual(removed, ["old.tmp-999999"]);
  } finally { removeTestDir(host); }
});

// Медленный зритель: держатель писал ему без оглядки, и очередь канала росла без предела.
test("медленный зритель не копит память держателя: отставший отключается, читающий получает весь вывод", { timeout: 60_000 }, async () => {
  await withHolder(async ({ dir, child }) => {
    const status = readHolderStatus(join(dir, STATUS_FILE));
    const fast = await connectHolder(status);
    let fastText = "";
    fast.on("out", (m) => { fastText += Buffer.from(m.data, "base64").toString("utf8"); });
    fast.subscribe();
    // Медленный: проходит проверку, получает снимок и больше не читает.
    const slow = connect(status.pipe);
    slow.on("error", () => {});
    let slowClosed = false;
    slow.on("close", () => { slowClosed = true; });
    const nonce = newNonce();
    await new Promise((resolve) => lineReader(slow, (m) => {
      if (m.type === "hello") send(slow, { type: "auth", nonce, proof: sign(status.key, "client", m.nonce) });
      else if (m.type === "ready") send(slow, { type: "subscribe" });
      else if (m.type === "snapshot") { slow.pause(); resolve(); }
    }));
    await tick();
    // 2,5 МБ вывода (3,4 МБ в base64) — в разы больше предела и буфера канала системы (и снимок со всем этим
    // выводом ещё меньше предела строки канала, MAX_LINE).
    const chunk = "x".repeat(64 * 1024);
    let sent = 0;
    for (let i = 0; i < 40; i++) { child.emit(chunk); sent += chunk.length; await tick(5); }
    // Не читающий сокет обрыва не замечает: читаем снова — и видим конец канала, а не весь вывод.
    let slowGot = 0;
    slow.on("data", (data) => { slowGot += data.length; });
    slow.resume();
    for (let i = 0; i < 300 && !slowClosed; i++) await tick(100);
    assert.ok(slowClosed, `отставший зритель не отключён после ${sent} знаков вывода`);
    // Вывод уходит base64 в строках JSON: весь он — больше 4/3 sent.
    assert.ok(slowGot < sent, `отставшему досталась только часть вывода: ${slowGot} знаков из ${Math.ceil(sent / 3) * 4} в base64`);
    for (let i = 0; i < 200 && fastText.length < sent; i++) await tick(20);
    assert.equal(fastText.length, sent, "читающий зритель получил весь вывод");
    assert.ok(/^x+$/.test(fastText));
    // Переподключение — свежий снимок со всем выводом.
    const again = await connectHolder(status);
    const snap = await new Promise((resolve) => { again.on("snapshot", (m) => resolve(m.data)); again.subscribe(); });
    assert.equal(snap.length, "SNAP:".length + sent);
    again.close();
    fast.close();
  }, { backlogLimit: 1024 * 1024 });
});

test("сервер: окно ушло, пока шло подключение к держателю, — подписка закрыта, место в пределе свободно", async () => {
  const { createTerminals, consolesRoot } = await import("../web-panel/terminals.mjs");
  const { mkdirSync, writeFileSync } = await import("node:fs");
  const home = mkdtempSync(join(tmpdir(), "ac-term-"));
  const env = { AGENT_CONSOLE_HOME: home };
  try {
    const dir = join(consolesRoot(env), "claude-dev");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, STATUS_FILE), JSON.stringify({ protocol: 1, pid: process.pid, pipe: "x", key: "k", agentId: "dev" }));
    let closed = 0, subscribed = 0;
    const connect = async () => ({ info: {}, on() { return this; }, subscribe() { subscribed++; }, close() { closed++; } });
    const terminals = createTerminals({ env, connect });
    for (let i = 0; i < 20; i++) assert.equal(await terminals.stream("claude-dev", { destroyed: true, on() {} }), true);
    assert.equal(closed, 20, "каждое подключение закрыто");
    assert.equal(subscribed, 0);
    let onClose = null;
    const res = { destroyed: false, writableEnded: false, writeHead() {}, write() {}, end() {}, on(event, fn) { if (event === "close") onClose = fn; } };
    assert.equal(await terminals.stream("claude-dev", res), true, "предел не исчерпан брошенными запросами");
    assert.equal(subscribed, 1);
    onClose();
  } finally { removeTestDir(home); }
});

// Окно не читает поток (зависшая вкладка): сервер копил бы его вывод без предела.
test("сервер: окно отстало сверх предела — поток закрыт (окно откроет его и получит свежий снимок); успевающее получает всё", async () => {
  const { createTerminals, consolesRoot } = await import("../web-panel/terminals.mjs");
  const home = mkdtempSync(join(tmpdir(), "ac-term-"));
  const env = { AGENT_CONSOLE_HOME: home };
  try {
    const dir = join(consolesRoot(env), "claude-dev");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, STATUS_FILE), JSON.stringify({ protocol: 1, pid: process.pid, pipe: "x", key: "k", agentId: "dev" }));
    const limit = 1000;
    const open = async () => {
      const handlers = {};
      const client = { closed: 0, info: {}, on(type, fn) { handlers[type] = fn; return client; }, subscribe() {}, close() { client.closed++; }, emit: (type, m) => handlers[type]?.(m) };
      // writableLength — как у настоящего ответа: всё записанное, пока окно не прочитало (read()).
      const res = { destroyed: false, writableEnded: false, writableLength: 0, lines: [], writeHead() {}, write(text) { res.lines.push(JSON.parse(text)); res.writableLength += text.length; }, end() { res.writableEnded = true; }, on(event, fn) { if (event === "close") res.close = fn; }, read() { res.writableLength = 0; } };
      const terminals = createTerminals({ env, connect: async () => client, backlogLimit: limit });
      assert.equal(await terminals.stream("claude-dev", res), true);
      return { client, res };
    };
    const big = "S".repeat(5000);   // снимок больше предела законно лежит в очереди целиком
    const outs = (res) => res.lines.filter((l) => l.type === "out").map((l) => l.data);

    const fast = await open();
    fast.client.emit("snapshot", { data: big, cols: 120, rows: 40 });
    for (let i = 0; i < 50; i++) { fast.client.emit("out", { data: `o${i}` }); fast.res.read(); }
    assert.equal(outs(fast.res).length, 50, "успевающее окно получило весь вывод");
    assert.equal(fast.res.writableEnded, false);
    fast.res.close();

    const slow = await open();
    slow.client.emit("snapshot", { data: big, cols: 120, rows: 40 });
    for (let i = 0; i < 200; i++) slow.client.emit("out", { data: "x".repeat(50) });
    assert.equal(slow.res.writableEnded, true, "отставшему окну поток закрыт");
    assert.equal(slow.client.closed, 1, "подписка у держателя снята");
    assert.ok(slow.res.writableLength <= big.length + limit + 300, `в очереди ${slow.res.writableLength}`);
  } finally { removeTestDir(home); }
});

test("перезапуск: прежний держатель доживает секунды — новый ждёт его ухода, а не отвечает «уже работает»", async () => {
  const { previousHolderStays } = await import("../console-host/start.mjs");
  let aliveUntil = Date.now() + 300;
  const connected = [];
  const connect = async () => { connected.push(1); return { close() {} }; };
  assert.equal(await previousHolderStays({ pid: 1 }, { waitMs: 2000, stepMs: 20, isAlive: () => Date.now() < aliveUntil, connect }), false, "ушёл — запускаем");
  assert.equal(connected.length, 0, "уходящего не спрашивают");
  assert.equal(await previousHolderStays({ pid: 1 }, { waitMs: 100, stepMs: 20, isAlive: () => true, connect }), true, "не ушёл и отвечает — уже работает");
  assert.equal(await previousHolderStays({ pid: 1 }, { waitMs: 100, stepMs: 20, isAlive: () => true, connect: async () => { throw new Error("нет"); } }), false, "pid жив, а канал молчит — не держатель");
});

// Прежние версии панели грузят console-host/runtime.mjs В СВОЁМ процессе обновления (их
// defaultInstallHost), где модули ядра уже загружены прежними. Новое имя из такого модуля —
// ошибка загрузки и откат обновления (выпуск 1.3071 на Windows: agent-status.mjs просил
// readJsonRequired у прежнего fsutil.mjs). Поэтому то, что runtime.mjs берёт из ядра, — списком
// имён, которые есть в ядре с 1.3002; расширять — только именами, которые там уже были.
test("runtime.mjs берёт из ядра только давние имена: его грузит обновление прежних версий", () => {
  const ROOT = new URL("../", import.meta.url);
  const ALLOWED = {
    "console-host/runtime.mjs": { "../console-core/paths.mjs": ["consoleHome"], "../console-core/platform/exec-search.mjs": [], "../console-core/platform/processes.mjs": ["pidAlive"] },
    "console-core/platform/processes.mjs": { "../winps.mjs": ["windowsPowerShellEnv"], "./exec-search.mjs": ["windowsProgram"] },
  };
  const importsOf = (file) => [...readFileSync(new URL(file, ROOT), "utf8").matchAll(/^import\s+(?:\{([^}]*)\}\s+from\s+)?"([^"]+)"/gm)]
    .filter((m) => !m[2].startsWith("node:"))
    .map((m) => [m[2], (m[1] ?? "").split(",").map((n) => n.trim().split(/\s+as\s+/)[0]).filter(Boolean)]);
  for (const [file, allowed] of Object.entries(ALLOWED)) {
    for (const [spec, names] of importsOf(file)) {
      assert.ok(spec in allowed, `${file}: импорт ${spec} — его прежнее обновление может держать прежним; см. начало console-host/runtime.mjs`);
      for (const name of names) assert.ok(allowed[spec].includes(name), `${file}: ${name} из ${spec} — нового имени у прежнего модуля нет`);
    }
  }
  assert.deepEqual(importsOf("console-host/runtime.mjs").map(([s]) => s).sort(), Object.keys(ALLOWED["console-host/runtime.mjs"]).sort(), "разбор импортов не сломан");
});
