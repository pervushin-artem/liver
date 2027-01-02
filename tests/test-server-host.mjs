// Панель на сервере без экрана: сторож для systemd (web-panel/serve.mjs), команды liver (web-panel/cli.mjs),
// первая настройка из терминала (cli-setup.mjs, cli-ask.mjs, qr.mjs) и то, что без экрана не ставится и названо
// недоступным. Настоящие установка, systemd и туннель SSH — tools/check-server.sh.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { linuxDriver } from "../claude-router/computer-linux.mjs";
import { commandsDir, resultsDir } from "../console-core/agent-status.mjs";
import { readHeadless, readLanguage, writeHeadless, writeLanguage } from "../console-core/i18n.mjs";
import { activeStopMark, clearStopMark, writeStopMark } from "../console-core/panel-stop-mark.mjs";
import { createServerWatch } from "../console-core/server-watch.mjs";
import { defaultPrepareParts } from "../console-core/update.mjs";
import { checkMachine } from "../install/setup.mjs";
import { createAsk } from "../web-panel/cli-ask.mjs";
import { runSetup } from "../web-panel/cli-setup.mjs";
import { createCli, tunnelCommand } from "../web-panel/cli.mjs";
import { qrSvg, qrText } from "../web-panel/qr.mjs";
import { servePanel } from "../web-panel/serve.mjs";
import { createWindowShell } from "../web-panel/server-window.mjs";
import { DEFAULT_PORT, HEADLESS_PORT, readPanelSettings } from "../web-panel/settings.mjs";
import { removeTestDir } from "./helpers/cleanup.mjs";

async function withEnv(run) {
  const home = mkdtempSync(join(tmpdir(), "server-host-"));
  try { await run({ ...process.env, AGENT_CONSOLE_HOME: join(home, "panel") }); } finally { removeTestDir(home); }
}

// --- сторож ------------------------------------------------------------------

/** Сторож с подставной панелью. state — что с ней; calls — что он запускал; часы идут по проверкам. */
function guard({ codes = () => 0, state = {} } = {}) {
  const panel = { server: true, service: true, stop: null, ...state };
  const calls = [];
  const signals = {};
  const log = [];
  let clock = 0;
  const done = servePanel({
    signals, log: (line) => log.push(line), now: () => clock, retryMs: 1, serviceGoneMs: 60_000,
    run: async (...args) => { calls.push(args.join(" ")); return codes(args.join(" "), calls.length, panel); },
    view: async () => ({
      endHung: async () => { const was = panel.hung ?? false; panel.hung = false; return was; },
      stepMs: 1, origin: () => "http://127.0.0.1:1", stopReason: () => panel.stop, serviceRuns: () => panel.service,
      createServerWatch: (options) => createServerWatch({ ...options, now: () => clock, probe: async () => { clock += 5_000; return panel.server; } }),
    }),
  });
  const until = async (good) => { for (let i = 0; i < 5_000 && !good(); i++) await sleep(1); assert.ok(good(), `${calls.join(" | ")}\n${log.join("\n")}`); };
  return { panel, calls, signals, log, done, until };
}
const OPEN = "open.mjs --no-browser";

test("сторож: первым — open.mjs (там ворота обновления), не вышло — повтор; остановка systemd гасит всё", async () => {
  const g = guard({ codes: (_call, number) => (number < 3 ? 1 : 0) });
  await g.until(() => g.log.includes("Liver is running"));
  assert.deepEqual(g.calls, [OPEN, OPEN, OPEN]);
  await sleep(30);
  assert.deepEqual([g.calls.length, g.log.length], [3, 1], "всё работает — ни запусков, ни строк в журнале");
  g.signals.stop();
  assert.equal(await g.done, 0);
  assert.equal(g.calls.at(-1), "cli.mjs stop");
});

test("сторож: пропавшие сервер и служба поднимаются; остановленное человеком — нет", async () => {
  const g = guard({ codes: (call, _number, panel) => { if (call === OPEN) Object.assign(panel, { server: true, service: true }); return 0; } });
  await g.until(() => g.log.length === 1);
  g.panel.server = false;
  await g.until(() => g.calls.length === 2 && g.panel.server);
  g.panel.service = false;
  await g.until(() => g.calls.length === 3 && g.panel.service);
  assert.deepEqual(new Set(g.calls), new Set([OPEN]));
  g.panel.stop = "stop";
  g.panel.server = false;
  assert.equal(await g.done, 0, "код 0: systemd не поднимает снова");
  assert.equal(g.calls.length, 3);
});

test("сторож: сервер завис и держит порт — его завершают, новый встаёт", async () => {
  const g = guard({ codes: (_call, number, panel) => { if (number === 1) return 0; if (panel.hung) return 1; panel.server = true; return 0; } });
  await g.until(() => g.log.length === 1);
  Object.assign(g.panel, { server: false, hung: true });
  await g.until(() => g.panel.server);
  assert.deepEqual([g.calls.length, g.panel.hung], [3, false]);
  assert.ok(g.log.some((line) => line.includes("stuck")));
  g.signals.stop();
  await g.done;
});

test("сторож: идёт переезд данных — ждёт; reload — перезапуск без остановки агентов, не вышел — обычный запуск", async () => {
  const g = guard({ codes: (call) => (call === "cli.mjs restart" ? 1 : 0), state: { stop: "move", server: false, service: false } });
  await sleep(50);
  assert.deepEqual(g.calls, [OPEN], "метка переезда: ничего не поднимать");
  Object.assign(g.panel, { stop: null, server: true, service: true });
  g.signals.reload();
  await g.until(() => g.calls.length === 3);
  assert.deepEqual(g.calls, [OPEN, "cli.mjs restart", OPEN]);
  g.signals.stop();
  await g.done;
});

// --- команды -----------------------------------------------------------------

test("команда туннеля: порт один и тот же с обеих сторон — иначе сервер не примет адрес страницы", () => {
  assert.equal(tunnelCommand({ port: 47822, host: "192.0.2.7", user: "liver" }), "ssh -L 47822:127.0.0.1:47822 liver@192.0.2.7");
  assert.equal(tunnelCommand({ port: 47822, host: "example.com", sshPort: "2222", user: "liver" }), "ssh -p 2222 -L 47822:127.0.0.1:47822 liver@example.com");
});

test("панель не работает: link, restart и update говорят, чем её запустить, и сами её не поднимают", () => withEnv(async (env) => {
  const cli = createCli({ env, out: () => {}, session: () => assert.fail("сеанс без панели") });
  for (const name of ["link", "tunnel", "restart", "update", "setup"]) await assert.rejects(cli[name]([]), /sudo liver start/, name);
  assert.equal(await cli.status([]), 1);
}));

test("остановка без сервера: метка первой, зависший сервер завершён, службе — выйти вместе с агентами", () => withEnv(async (env) => {
  const silent = { stopModels: async () => {}, endServer: async () => assert.fail("панель ещё не запускалась") };
  assert.equal(await createCli({ env, out: () => {}, startService: () => assert.fail("панель ещё не запускалась"), ...silent }).stop(), 0);
  const port = 2_000;
  mkdirSync(env.AGENT_CONSOLE_HOME, { recursive: true });
  writeFileSync(join(env.AGENT_CONSOLE_HOME, "web-panel.json"), JSON.stringify({ port, secret: "s".repeat(64) }));
  const steps = [];
  /** Служба, которая берёт команду при запуске, — как настоящая. */
  let tries = 0;
  const startService = async () => {
    if (++tries === 1) return; // прежняя служба ещё выходит и команду уже не берёт
    const dir = commandsDir(env);
    const [name] = readdirSync(dir);
    const { action, value } = JSON.parse(readFileSync(join(dir, name), "utf8"));
    steps.push(`${action} ${value}`);
    mkdirSync(resultsDir(env), { recursive: true });
    writeFileSync(join(resultsDir(env), name), JSON.stringify({ ok: action === "quit", message: "" }));
  };
  const cli = createCli({ env, out: () => {}, serviceWaitMs: 50, startService, stopModels: async () => {}, endServer: async () => { steps.push(activeStopMark(port)?.reason); } });
  try {
    assert.equal(await cli.stop(), 0);
    assert.deepEqual(steps, ["stop", "quit agents"]);
    writeStopMark(port, "move");
    await assert.rejects(cli.stop(), "идёт переезд данных: его метку не трогать");
    assert.equal(activeStopMark(port)?.reason, "move");
  } finally { clearStopMark(port); }
}));

// --- настройка ---------------------------------------------------------------

const TOKEN = `123456:${"A".repeat(35)}`;
const SECRET = "ABCD EFGH";

/** Сервер панели, каким его видит настройка: защита включена — новый проект и агент только с кодом. */
function fakePanel(env, { enrolled = false, agents = [] } = {}) {
  const asked = [];
  const now = { enrolled, connected: false, projects: [], agents, until: 0 };
  const needCode = () => { if (now.enrolled && now.until <= Date.now()) throw new Error("нужен код"); };
  const request = async (method, path, body) => {
    asked.push([method, path, body]);
    switch (`${method} ${path}`) {
      case "GET /api/i18n": return { language: readLanguage(env) };
      case "PUT /api/language": return { language: writeLanguage(env, body.language) };
      case "GET /api/state": return { guard: { enrolled: now.enrolled, ownerUserId: now.enrolled ? "1000001" : "", elevatedUntil: now.until }, projects: now.projects, agents: now.agents };
      case "POST /api/accounts/refresh": return { claude: { connected: now.connected }, codex: { connected: false } };
      case "POST /api/projects": needCode(); now.projects.push({ id: "home", name: body.name }); return { projects: now.projects };
      case "POST /api/telegram/check-token": if (now.slow) now.until = 0; return body.token === TOKEN ? { ok: true, username: "example_bot" } : { ok: false, error: "плохой токен" };
      case "POST /api/guard/enroll": return { secret: SECRET, uri: "otpauth://totp/x?secret=ABCD" };
      case "POST /api/guard/enroll/confirm":
      case "POST /api/elevate":
        if (body.code !== "123456") throw new Error("неверный код");
        Object.assign(now, { enrolled: true, until: Date.now() + 300_000 });
        return {};
      case "POST /api/agents":
        needCode();
        now.agents.push(body);
        return { created: "a" };
      default: return assert.fail(`${method} ${path}`);
    }
  };
  return { asked, now, request };
}

async function setup(env, panel, answers, options = {}) {
  const input = new PassThrough();
  const shown = [];
  const asking = createAsk({ input, output: { write: (text) => shown.push(String(text)) } });
  input.end(answers.map((line) => `${line}\n`).join(""));
  await runSetup({ env, request: panel.request, asking, out: (text) => shown.push(text), signIn: { claude: async () => { panel.now.connected = true; return true; }, codex: () => assert.fail("выбран Claude") }, ...options });
  return shown.join("\n");
}

test("первая настройка: язык, вход, проект, бот, защита, агент; токен на экран не попадает", () => withEnv(async (env) => {
  const panel = fakePanel(env);
  const ru = "2";
  const shown = await setup(env, panel, [ru, "9", "1", "Помощник", "разбирает почту", "имя", "1000001", "12", "000000", "123456", "Дом", "не токен", TOKEN]);
  assert.equal(readLanguage(env), "ru");
  const agent = panel.now.agents[0];
  assert.deepEqual([agent.engine, agent.project, agent.purpose, agent.role, agent.token, agent.allowedUsers], ["claude", "home", "Помощник", "разбирает почту", TOKEN, ["1000001"]]);
  assert.ok(agent.defaultModel);
  assert.ok(!shown.includes(TOKEN), "токен виден на экране");
  assert.ok(shown.includes(SECRET) && shown.includes("▀"), "ключ и QR-код показаны");
  assert.ok(shown.includes("@example_bot") && shown.includes("плохой токен") && shown.includes("неверный код"));
  assert.ok(panel.asked.findIndex(([, path]) => path === "/api/guard/enroll/confirm") < panel.asked.findIndex(([, path]) => path === "/api/agents"));
}));

test("повторный запуск не проходит сделанное заново; обрыв ввода — не ошибка, сделанное остаётся", () => withEnv(async (env) => {
  writeLanguage(env, "ru");
  const ready = fakePanel(env, { enrolled: true, agents: [{}] });
  ready.now.connected = true;
  await setup(env, ready, ["нет"]);
  assert.deepEqual(ready.asked.map(([method]) => method), ["GET", "GET"]);
  await setup(env, ready, ["да", "1", "Второй", "", "123456", "Дом", TOKEN]);
  assert.ok(!ready.asked.some(([, path]) => path.startsWith("/api/guard/enroll")), "защита уже включена");
  assert.deepEqual(ready.now.agents.at(-1).allowedUsers, ["1000001"]);
  ready.now.slow = true; // токен искали дольше, чем действует код
  ready.now.until = 0;
  await setup(env, ready, ["да", "1", "Третий", "", "123456", "1", TOKEN, "123456"]);
  assert.equal(ready.now.agents.length, 3);
  const again = fakePanel(env, { enrolled: true, agents: [{}] });
  await setup(env, again, ["1"], { loginOnly: true });
  assert.deepEqual([again.now.connected, again.now.agents.length], [true, 1], "вход заново: агент не заводится");
  const cut = fakePanel(env);
  assert.match(await setup(env, cut, ["1", "Помощник"]), /sudo liver setup/);
  assert.equal(cut.now.agents.length, 0);
}));

test("секрет в терминале: набранное не печатается, обычный ответ — печатается", async () => {
  const input = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {} });
  let shown = "";
  const output = Object.assign(new PassThrough(), { columns: 80 });
  output.on("data", (chunk) => { shown += chunk; });
  const asking = createAsk({ input, output });
  const name = asking.ask("имя ");
  input.write("Помощник\r");
  assert.equal(await name, "Помощник");
  const token = asking.ask("токен ", { hidden: true });
  input.write(`${TOKEN}\r`);
  assert.equal(await token, TOKEN);
  asking.close();
  await sleep(20);
  assert.ok(shown.includes("Помощник"), "негатив-контроль: обычный ответ виден");
  assert.ok(!shown.includes("AAAA"), "секрет напечатан");
});

test("QR-код в терминале — тот же, что на странице: те же тёмные клетки и светлые поля", () => {
  const text = "otpauth://totp/Liver:owner?secret=TESTTEST&issuer=Liver";
  const svg = qrSvg(text);
  const size = Number(/viewBox="0 0 (\d+)/.exec(svg)[1]);
  const page = new Set([...svg.matchAll(/M(\d+) (\d+)h1v1h-1z/g)].map(([, col, row]) => `${row}:${col}`));
  const terminal = new Set();
  const rows = qrText(text).split("\n");
  rows.forEach((line, at) => [...line.matchAll(/38;5;(\d+);48;5;(\d+)m▀/g)].forEach(([, top, bottom], col) => {
    if (top === "16") terminal.add(`${at * 2}:${col}`);
    if (bottom === "16") terminal.add(`${at * 2 + 1}:${col}`);
  }));
  assert.equal(rows.length, Math.ceil(size / 2));
  assert.ok(page.size > 200);
  assert.deepEqual(terminal, page);
  for (const cell of page) for (const at of cell.split(":").map(Number)) assert.ok(at >= 4 && at < size - 4, "поля вокруг кода");
});

// --- без экрана ----------------------------------------------------------------

test("порт панели на сервере другой: туннель занимает тот же номер на компьютере, где своя панель", () => withEnv(async (env) => {
  const port = () => readPanelSettings(env, { create: true }).port;
  const file = join(env.AGENT_CONSOLE_HOME, "web-panel.json");
  assert.equal(port(), DEFAULT_PORT);
  writeHeadless(env, true);
  assert.equal(port(), DEFAULT_PORT, "выбранный порт не меняется");
  rmSync(file);
  assert.equal(port(), HEADLESS_PORT);
  assert.equal(JSON.parse(readFileSync(file, "utf8")).port, HEADLESS_PORT);
}));

test("окно без экрана: не ставится ни при запуске, ни обновлением, а «Настройки» говорят почему", () => withEnv(async (env) => {
  let ensured = 0;
  const shell = createWindowShell({ env, tr: (key) => key, platform: "linux", failed: assert.fail }, {
    windowShell: { ensure: async () => { ensured += 1; return {}; }, status: () => ({ state: "ready" }) }, updating: () => false,
  });
  const view = () => shell.routes.find(([method, path]) => method === "GET" && path.test("/api/window"))[2]();
  const git = async ([, what]) => { if (what.endsWith("package-parts.json")) return JSON.stringify({ shell: {} }); throw new Error("нет"); };
  let updated = 0;
  const prepare = () => defaultPrepareParts("v1", { env, git, ensureShell: async () => { updated += 1; } });

  shell.start();
  await prepare();
  assert.deepEqual([ensured, updated, view().state], [1, 1, "ready"], "негатив-контроль: на компьютере ставится");
  writeHeadless(env, true);
  await sleep(5);
  shell.start();
  await prepare();
  assert.deepEqual([ensured, updated, view()], [1, 1, { state: "headless" }]);
}));

test("проверка машины: без экрана программы управления компьютером не нужны", async () => {
  const check = (headless) => checkMachine({
    platform: "linux", nodeVersion: "22.0.0", uid: 1000, headless, exists: () => true, codexPath: () => "", t: (key) => key,
    run: async (program) => { if (["xdotool", "import", "notify-send"].includes(program)) throw new Error("нет"); return "1"; },
  });
  const keys = (results) => results.map(({ text }) => text);
  assert.ok(keys(await check(false)).includes("install.setup.computer_missing"));
  const server = keys(await check(true));
  assert.ok(server.includes("install.setup.headless") && !server.includes("install.setup.computer_missing"));
});

test("управление компьютером без экрана — отказ словами, а не сбой программы", async () => {
  const driver = linuxDriver({ env: {}, exec: () => assert.fail("без экрана ничего не запускать") });
  await assert.rejects(driver.call({ op: "screens" }), /недоступно: у этого компьютера нет экрана/);
});

test("признак сервера не задевает остальные настройки; испорченный файл — обычный компьютер", () => withEnv(async (env) => {
  writeLanguage(env, "ru");
  assert.equal(readHeadless(env), false);
  writeHeadless(env, true);
  assert.deepEqual([readHeadless(env), readLanguage(env)], [true, "ru"]);
  mkdirSync(env.AGENT_CONSOLE_HOME, { recursive: true });
  writeFileSync(join(env.AGENT_CONSOLE_HOME, "settings.json"), "{");
  assert.equal(readHeadless(env), false);
}));
