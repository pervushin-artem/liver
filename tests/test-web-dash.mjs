// Вычисления обзора и расписания веб-панели (web-panel/public/dash.js) — тем же
// файлом, что исполняет страница: он грузится в изолированный контекст vm, без
// копии логики в тесте. Наборы сверяются РАВЕНСТВОМ и выводятся из каталога
// состояний, а не перечисляются рядом с проверкой.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import test from "node:test";

import { AGENT_STATES } from "../console-core/index.mjs";
import { engineTableForPage } from "../console-core/engines.mjs";
import { translator } from "../console-core/i18n.mjs";
import { computeNext, scheduleFromInput, validateSchedule } from "../console-core/timers.mjs";
import { nextRun, zonedParts } from "../console-core/cron-schedule.mjs";
import { nativeEmptyChildren } from "./helpers/native-children.mjs";
import { appScripts, pageScripts } from "./helpers/page-scripts.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => readFileSync(join(root, rel), "utf8").replace(/^﻿/, "");
// Код страницы целиком — корень app.js и его части app-*.js в порядке index.html: для проверок
// «нигде больше» и «в одном месте». Проверка одной функции читает её файл.
const appCode = () => appScripts().map((name) => read(`web-panel/public/${name}`)).join("\n");

function loadDash() {
  const sandbox = {};
  sandbox.globalThis = sandbox;
  sandbox.Intl = Intl;
  runInNewContext(read("web-panel/public/dash.js"), sandbox, { filename: "dash.js" });
  runInNewContext(read("web-panel/public/dash-agent.js"), sandbox, { filename: "dash-agent.js" });
  // Подписи — из русского словаря (locales/ru): тем же переводчиком, что у страницы.
  sandbox.AgentDash.setTranslator(translator("ru"));
  // Таблица движков — та же, что сервер отдаёт странице в /api/state (engineCaps).
  sandbox.AgentDash.setEngines(engineTableForPage());
  return sandbox.AgentDash;
}
const dash = loadDash();

const healthyRegistry = (engine = "claude") => ({ engine, tokenSet: true, access: { ok: true, warnings: [], guard: { state: "approved" } } });
/** По одному агенту на каждое состояние каталога. */
function rowPerState(states) {
  return states.map((s, i) => ({
    key: `${i % 3 === 1 ? "codex" : "claude"}:a${i}`, name: `агент ${i}`, projectName: "п",
    entry: { state: s.code, label: s.label }, registry: healthyRegistry(i % 3 === 1 ? "codex" : "claude"),
  }));
}

test("страница грузит вычисления до своего кода", () => {
  const html = read("web-panel/public/index.html");
  const scripts = [...html.matchAll(/<script src="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(scripts, ["page-load.js", "xterm.js", "xterm-addon-fit.js", "polls.js", "unfinished.js", "i18n.js", "dash.js", "dash-agent.js", "memory.js", "welcome.js", "app-api.js", "window-view.js", "app-i18n.js", "app-dom.js", "app-guard.js", "app-state.js", "app-overview.js", "app-lifecycle.js", "app-agent.js", "app-wizard.js", "app-settings.js", "app-local-models.js", "app-elevation.js", "app-window.js", "app-disk.js", "app.js", "pause.js", "timers.js", "chatview.js", "activity.js", "card.js", "terminals.js"],
    "сначала тот, кто замечает незагруженный скрипт; терминал, опросы страницы и словарь, вычисления — до кода страницы; пауза агентов, таймеры, разговоры, лента, карточка агента и ящик «Работа агента» — после кода страницы (app-*.js, корень app.js — последним), на чьих api/h/t они стоят; части кода страницы — по порядку: имя, нужное при загрузке, объявлено раньше");
  const page = appCode() + read("web-panel/public/timers.js");
  for (const name of ["attentionItems", "shortWhen", "timerChips", "scheduleByHour", "scheduleSummary", "RUN_NOTES", "relWhen", "timerActions", "lastRunLine", "timerFormOf", "timerBodyOf"]) {
    assert.ok(name in dash, `dash.js не отдаёт ${name}`);
    assert.match(page, new RegExp(`\\b${name}\\b`));
  }
});

test("полоса «Требуют внимания»: ровно состояния с fix в каталоге — ни больше, ни меньше", () => {
  const rows = rowPerState(AGENT_STATES);
  const items = dash.attentionItems(rows, AGENT_STATES);
  const flagged = new Set(items.map((i) => rows.find((r) => r.key === i.key).entry.state));
  const expected = new Set(AGENT_STATES.filter((s) => s.fix).map((s) => s.code));
  assert.deepEqual([...flagged].sort(), [...expected].sort());
  assert.ok(expected.size > 0);
  // Негатив-контроль: состояние, которому каталог дал fix, появляется в полосе без правки страницы.
  const extra = [...AGENT_STATES, { code: "brand-new", label: "НОВОЕ", tone: "danger", hint: "h", fix: { action: "restart" } }];
  const more = dash.attentionItems(rowPerState(extra), extra);
  assert.equal(more.length, items.length + 1);
  // И обратное: снятый fix убирает состояние из полосы.
  const without = AGENT_STATES.map((s) => (s.code === "duplicate" ? { ...s, fix: null } : s));
  assert.equal(dash.attentionItems(rowPerState(without), without).length, items.length - 1);
});

test("кнопка исправления: действие из каталога, «Разбудить» — только у Claude, страница — с подписью каталога", () => {
  for (const s of AGENT_STATES.filter((x) => x.fix)) {
    for (const engine of ["claude", "codex"]) {
      const [item] = dash.attentionItems([{ key: `${engine}:x`, name: "x", entry: { state: s.code, label: s.label }, registry: healthyRegistry(engine) }], AGENT_STATES);
      assert.ok(item, s.code);
      if (s.fix.action === "wake" && engine !== "claude") assert.deepEqual({ ...item.fix }, { page: "agent", label: "Открыть" });
      else if (s.fix.action) assert.deepEqual({ ...item.fix }, { action: s.fix.action });
      else assert.deepEqual({ ...item.fix }, { page: "agent", label: s.fix.label });
      assert.equal(item.hint, s.hint);
      assert.equal(item.tag, s.label);
    }
  }
});

test("супервизор молчит — по устаревшему состоянию не зовём, предупреждения реестра остаются", () => {
  const rows = rowPerState(AGENT_STATES);
  rows[0].registry = { ...healthyRegistry(), tokenSet: false };
  const items = dash.attentionItems(rows, AGENT_STATES, { supervisorRunning: false });
  assert.deepEqual([...items.map((i) => i.key)], [rows[0].key]);
  assert.deepEqual([...items[0].warnings], ["не подключён бот Telegram"]);
  assert.equal(items[0].tag, "");
});

test("без токена — «Подключить бота» прямо к карточке бота; у состояния из каталога — его подпись, но тоже к карточке", () => {
  const [plain] = dash.attentionItems([{ key: "claude:x", name: "x", entry: { state: "idle", label: "простаивает" }, registry: { ...healthyRegistry(), tokenSet: false } }], AGENT_STATES);
  assert.deepEqual({ ...plain.fix }, { page: "agent", label: "Подключить бота", focus: "agent-token" });
  assert.equal(plain.hint, "не подключён бот Telegram");
  const needToken = AGENT_STATES.find((s) => s.code === "need-token");
  const [state] = dash.attentionItems([{ key: "claude:x", name: "x", entry: { state: "need-token", label: needToken.label }, registry: { ...healthyRegistry(), tokenSet: false } }], AGENT_STATES);
  assert.deepEqual({ ...state.fix }, { page: "agent", label: needToken.fix.label, focus: "agent-token" });
  // Действие пульта (упал, нет токена) остаётся действием: фокус — только у перехода на страницу.
  const crashed = AGENT_STATES.find((s) => s.code === "crashed");
  const [action] = dash.attentionItems([{ key: "claude:x", name: "x", entry: { state: "crashed", label: crashed.label }, registry: { ...healthyRegistry(), tokenSet: false } }], AGENT_STATES);
  assert.deepEqual({ ...action.fix }, { action: crashed.fix.action });
  // Карточка токена на странице агента — с тем же id.
  assert.match(read("web-panel/public/app-agent.js"), /class: "card", id: "agent-token"/);
});

test("«Разбудить» — только у живого стоящего агента движка с будильником, не у работающего и не у спящего", () => {
  const { claude, codex } = engineTableForPage();
  assert.equal(claude.wake, true);
  for (const state of ["idle", "api-stall"]) assert.equal(dash.wakeOffered({ state }, claude), true, state);
  for (const state of ["working", "sleeping", "sleep-probe-failed", "starting", "limit", "need-login", "crashed"]) assert.equal(dash.wakeOffered({ state }, claude), false, state);
  assert.equal(dash.wakeOffered({ state: "idle" }, codex), false, "у движка без будильника");
  assert.equal(dash.wakeOffered(null, claude), false);
});

test("голос в «Настройках»: «скоро будет готово» — только пока ставится и без кнопки; кнопка — когда не встало или убрано", () => {
  const base = { available: true, target: "win-x64", removed: false, state: "missing", job: null };
  const pick = (v) => { const x = dash.voiceCardView(v); return { text: x.text?.[0] ?? null, install: x.install, remove: x.remove, progress: x.progress, failed: x.failed }; };
  assert.deepEqual(pick({ ...base, job: { running: true, step: "engine" } }), { text: "voice.state.pending", install: null, remove: false, progress: true, failed: false });
  assert.deepEqual(pick({ ...base, job: { running: false, step: "failed", error: "сеть" } }), { text: "voice.state.missing", install: "voice.install_first", remove: false, progress: false, failed: true });
  assert.deepEqual(pick(base), { text: "voice.state.missing", install: "voice.install_first", remove: false, progress: false, failed: false });
  assert.deepEqual(pick({ ...base, removed: true }), { text: "voice.state.removed", install: "voice.install", remove: false, progress: false, failed: false });
  assert.deepEqual(pick({ ...base, state: "installed", version: "1", model: "m" }), { text: "voice.state.installed", install: "voice.reinstall", remove: true, progress: false, failed: false });
  assert.deepEqual(pick({ ...base, state: "installed", job: { running: true, step: "model" } }), { text: "voice.state.installed", install: null, remove: false, progress: true, failed: false });
  assert.deepEqual(pick({ ...base, available: false }), { text: "voice.state.unavailable", install: null, remove: false, progress: false, failed: false });
  assert.deepEqual(pick({ ...base, state: "broken" }), { text: "voice.state.broken", install: "voice.reinstall", remove: true, progress: false, failed: false });
  // Все ключи — в словаре обоих языков.
  for (const lang of ["ru", "en"]) for (const key of ["voice.state.pending", "voice.state.missing", "voice.state.removed", "voice.install", "voice.install_first", "voice.reinstall"]) assert.notEqual(translator(lang)(key), key, `${lang}: ${key}`);
});

test("голос: видеокарта или процессор словами, причина, последнее голосовое и кнопка CUDA", () => {
  // Объекты из контекста страницы (vm) — сверяем как данные.
  const lines = (d) => JSON.parse(JSON.stringify(dash.voiceDeviceLines(d)));
  const keys = (d) => lines(d).lines.map(([key]) => key);
  assert.deepEqual(lines(null), { lines: [], cuda: null });
  assert.deepEqual(lines({ uses: "gpu", backend: "vulkan", device: "RX 7800 XT" }).lines, [["voice.device.gpu", { device: "RX 7800 XT", backend: "Vulkan" }]]);
  assert.deepEqual(keys({ uses: "gpu", backend: "metal" }), ["voice.device.gpu_apple"]);
  assert.deepEqual(lines({ uses: "cpu", threads: 4, reason: "failed", error: "device lost" }).lines, [["voice.device.cpu", { threads: 4 }], ["voice.reason.failed", { error: "device lost" }]]);
  // Видеокарта в работе, а последнее шло на процессоре (была занята) или видеокарта упала посреди него.
  assert.deepEqual(keys({ uses: "gpu", backend: "cuda", device: "RTX", last: { kind: "cpu", reason: "busy" } }), ["voice.device.gpu", "voice.last.cpu"]);
  assert.match(lines({ uses: "gpu", backend: "cuda", device: "RTX", last: { kind: "cpu", reason: "busy" } }).lines[1][1].reason, /занята/);
  assert.deepEqual(keys({ uses: "cpu", threads: 4, reason: "failed", last: { kind: "cpu", fellBack: true } }), ["voice.device.cpu", "voice.reason.failed", "voice.last.fell_back"]);
  // CUDA: предложение с размером и кнопка «Включить»; включена — «Убрать».
  assert.deepEqual(lines({ uses: "gpu", backend: "vulkan", device: "RTX", cuda: { offer: true, on: false, bytes: 4.5e8 } }).cuda, { button: "voice.cuda.on", on: true, size: "450" });
  assert.deepEqual(lines({ uses: "gpu", backend: "cuda", build: "cuda", device: "RTX", cuda: { offer: false, on: true, bytes: 0 } }).cuda.button, "voice.cuda.off");
  assert.ok(keys({ uses: "gpu", backend: "cuda", build: "cuda", device: "RTX", cuda: { on: true } }).includes("voice.cuda.active"));
  assert.ok(!keys({ uses: "gpu", backend: "vulkan", build: "vulkan", device: "RTX", cuda: { on: true } }).includes("voice.cuda.active"), "CUDA выбрана, но не подошла — «включено» не говорим");
  assert.deepEqual(lines({ uses: "gpu", backend: "vulkan", build: "vulkan", device: "RTX", cuda: { on: true, failed: "driver" } }).lines[1], ["voice.cuda.failed", { error: "driver" }]);
  // Каждая причина и строка — в словаре обоих языков.
  const all = ["voice.device.gpu", "voice.device.gpu_apple", "voice.device.cpu", "voice.last.gpu", "voice.last.cpu", "voice.last.fell_back", "voice.cuda.offer", "voice.cuda.active", "voice.cuda.failed", "voice.cuda.on", "voice.cuda.off",
    ...["no_build", "no_gpu", "no_device", "pending", "failed", "probe_failed", "install_failed", "download_failed", "busy", "vram"].map((r) => `voice.reason.${r}`), "voice.step.gpu", "voice.step.gpu_check"];
  for (const lang of ["ru", "en"]) for (const key of all) assert.notEqual(translator(lang)(key), key, `${lang}: ${key}`);
});

test("предупреждения реестра — полным списком", () => {
  const agent = {
    engine: "codex", tokenSet: false, access: { ok: true, warnings: ["a", "b", "c"], risks: ["a", "b"], guard: { state: "drift" } },
    bridge: { authFailure: true, isolation: { ok: false } },
  };
  assert.deepEqual([...dash.registryWarnings(agent)], [
    "не подключён бот Telegram", "доступ: 2 риска", "доступ изменён в обход панели", "нужен вход в Codex", "агент не запустился из‑за ошибки проверки защиты",
  ]);
  assert.deepEqual([...dash.registryWarnings(healthyRegistry())], []);
  assert.deepEqual([...dash.registryWarnings({ ...healthyRegistry(), access: { ok: false } })], ["доступ не читается"]);
  // Группа по белому списку — режим работы, а не ошибка: пояснения есть, рисков нет — не зовём.
  assert.deepEqual([...dash.registryWarnings({ ...healthyRegistry(), access: { ok: true, warnings: ["a", "b", "c"], risks: [] } })], []);
  // Каталог агента не определить (негодный проект в реестре): одна причина сервера, без «бота»
  // и «доступа» — и кнопка ведёт на страницу агента, а не к карточке токена.
  const broken = { ...healthyRegistry(), tokenSet: false, access: { ok: false, error: "x" }, problem: "bot: негодный проект" };
  assert.deepEqual([...dash.registryWarnings(broken)], ["bot: негодный проект"]);
  const [item] = dash.attentionItems([{ key: "claude:bot", name: "bot", entry: { state: "closed", label: "закрыт" }, registry: broken }], AGENT_STATES);
  assert.equal(item.hint, "bot: негодный проект");
  assert.equal(item.fix.focus, undefined);
});

test("лимит подписки: в «Требуют внимания» — строка сервера со сроком, кнопка ведёт на страницу агента", () => {
  const entry = { state: "limit", label: "ЛИМИТ", limit: { until: "2026-12-28T01:09:00.000Z", engine: "codex", message: "Лимит ChatGPT закончился — агент ответит после 04:09" } };
  const [item] = dash.attentionItems([{ key: "codex:x", name: "x", entry, registry: healthyRegistry("codex") }], AGENT_STATES);
  assert.equal(item.hint, entry.limit.message);
  assert.equal(item.fix.page, "agent");
  const [plain] = dash.attentionItems([{ key: "codex:x", name: "x", entry: { state: "limit", label: "ЛИМИТ" }, registry: healthyRegistry("codex") }], AGENT_STATES);
  assert.equal(plain.hint, AGENT_STATES.find((s) => s.code === "limit").hint, "срока нет — подсказка состояния");
});

test("секретарь в резерве — не неполадка: в «Требуют внимания» не идёт, упавший — идёт", () => {
  const reserve = AGENT_STATES.find((s) => s.code === "reserve");
  assert.equal(reserve.fix, null, "резерв человека не зовёт");
  assert.equal(dash.attentionItems([{ key: "secretary:desk", name: "desk", entry: { state: "reserve", label: reserve.label }, registry: null }], AGENT_STATES).length, 0);
  const [crashed] = dash.attentionItems([{ key: "secretary:desk", name: "desk", entry: { state: "crashed" }, registry: null }], AGENT_STATES);
  assert.deepEqual({ ...crashed.fix }, { action: "start" }, "упавший секретарь — по-прежнему зовёт");
  assert.equal(dash.isAwake("reserve"), false, "«Только не спящие» прячет резерв");
});

test("защита Codex не подтвердилась — кнопка чинит запуском, а не ведёт в настройки", () => {
  const registry = { ...healthyRegistry("codex"), bridge: { isolation: { ok: false } } };
  const [down] = dash.attentionItems([{ key: "codex:x", name: "x", entry: { state: "closed" }, registry }], AGENT_STATES);
  assert.deepEqual({ ...down.fix }, { action: "start" }, "не запущен — «Запустить»");
  const [alive] = dash.attentionItems([{ key: "codex:x", name: "x", entry: { state: "idle", pid: 7 }, registry }], AGENT_STATES);
  assert.deepEqual({ ...alive.fix }, { action: "restart" }, "жив — «Перезапустить»");
  assert.equal(down.hint, "агент не запустился из‑за ошибки проверки защиты");
});

test("вход в ChatGPT сменился — зовём перезапустить агента, а не войти заново", () => {
  const registry = (loginRestart) => ({ ...healthyRegistry("codex"), bridge: { authFailure: true, loginRestart, isolation: { ok: true } } });
  const restartHint = translator("ru")("dash.warn.codex_restart");
  const state = AGENT_STATES.find((s) => s.code === "need-login");
  const item = (loginRestart, entry) => dash.attentionItems([{ key: "codex:x", name: "x", entry, registry: registry(loginRestart) }], AGENT_STATES)[0];
  const needLogin = { state: "need-login", label: state.label, pid: 7 };
  assert.deepEqual([{ ...item(true, needLogin).fix }, item(true, needLogin).hint], [{ action: "restart" }, restartHint]);
  assert.deepEqual([{ ...item(true, { state: "closed" }).fix }, item(true, { state: "closed" }).hint], [{ action: "start" }, restartHint], "не запущен — новый запуск прочитает вход сам");
  assert.equal(item(false, needLogin).hint, state.hint, "вход истёк — подсказка каталога");
  assert.equal(item(false, needLogin).fix.action, undefined);
  assert.equal(dash.stateHint(state, registry(true)), restartHint, "страница агента — то же");
  assert.equal(dash.stateHint(state, healthyRegistry("claude")), state.hint);
  // Подсказка значка состояния — настоящая statusBadge страницы.
  const source = read("web-panel/public/app-state.js").replaceAll("\r\n", "\n");
  const from = source.indexOf("function statusBadge(");
  const page = { state: { agents: [{ key: "codex:x", ...registry(true) }, { key: "codex:y", ...registry(false) }] }, AgentDash: dash,
    stateOf: (code) => AGENT_STATES.find((s) => s.code === code), h: (_tag, props) => props.title, t: (key) => key };
  runInNewContext(source.slice(from, source.indexOf("\n}\n", from) + 2), page);
  assert.equal(page.statusBadge({ key: "codex:x", ...needLogin }), restartHint, "значок не зовёт войти заново");
  assert.equal(page.statusBadge({ key: "codex:y", ...needLogin }), state.hint);
  assert.equal(page.statusBadge({ state: "need-login", label: "x" }), state.hint, "чат без своего агента в строке — каталог");
});

test("колонка таймеров: действующие по сроку, пауза следом, закончившиеся не показываются", () => {
  const now = new Date(2026, 9, 31, 14, 58);
  const at = (d, h, m) => new Date(2026, 9, d, h, m).toISOString();
  const timers = [
    { id: "t-1", agent: "a", title: "поздний", enabled: true, nextFireAt: at(31, 18, 0) },
    { id: "t-2", agent: "a", title: "пауза", enabled: false, nextFireAt: at(31, 9, 0) },
    { id: "t-3", agent: "a", title: "ранний", enabled: true, nextFireAt: at(31, 15, 5), status: "failed" },
    { id: "t-4", agent: "a", title: "кончился", enabled: true, nextFireAt: at(31, 10, 0), status: "finished", state: "ended" },
    { id: "t-5", agent: "b", title: "чужой", enabled: true, nextFireAt: at(31, 11, 0) },
    { id: "t-6", agent: "a", title: "завтра", enabled: true, nextFireAt: at(32, 9, 0) },
  ];
  const chips = dash.timerChips(timers, "a", now);
  assert.deepEqual(chips.map((c) => `${c.when} ${c.title}${c.paused ? " p" : ""}${c.failed ? " f" : ""}`),
    ["15:05 ранний f", "18:00 поздний", "завтра 09:00 завтра", "09:00 пауза p"]);
  assert.equal(chips[0].at, at(31, 15, 5), "точный срок — для «сегодня в 15:05» в карточке");
  assert.equal(dash.shortWhen(at(20, 9, 0), now), "20.10");
  assert.equal(dash.shortWhen("не дата", now), "—");
});

test("расписание дня: блоки по часам, линия «сейчас» перед первым предстоящим", () => {
  const now = new Date(2026, 9, 31, 14, 58);
  const at = (h, m) => new Date(2026, 9, 31, h, m).toISOString();
  const runs = [
    { at: at(9, 0), status: "delivered", title: "a" },
    { at: at(9, 30), status: "failed", title: "b" },
    { at: at(14, 30), status: "skipped", title: "c" },
    { at: at(15, 0), status: "upcoming", title: "d" },
    { at: at(15, 0), status: "paused", title: "e" },
    { at: at(23, 30), status: "upcoming", title: "f" },
  ];
  const hours = dash.scheduleByHour(runs, now);
  const shape = (list) => [...list].map((b) => `${b.nowAbove ? "|" : ""}${b.label}:${b.runs.map((r) => `${r.title}${r.past ? "-" : "+"}${r.nowBefore ? "|" : ""}`).join(",")}`);
  // Сейчас 14:58, первый предстоящий — в 15:00: линия над заголовком «15:00», а не под ним.
  assert.deepEqual(shape(hours), ["09:00:a-,b-", "14:00:c-", "|15:00:d+,e+", "23:00:f+"]);
  // Предстоящий в том же часе — линия перед ним, внутри часа.
  assert.deepEqual(shape(dash.scheduleByHour([...runs.slice(0, 3), { at: at(14, 59), status: "upcoming", title: "g" }], now)), ["09:00:a-,b-", "14:00:c-,g+|"]);
  assert.ok(!hours.some((b) => b.nowAfter));
  // Всё уже было — линия после последнего блока.
  const done = dash.scheduleByHour(runs.slice(0, 3), now);
  assert.equal(done.at(-1).nowAfter, true);
  assert.equal(done.flatMap((b) => b.runs).filter((r) => r.nowBefore).length, 0);
  assert.deepEqual({ ...dash.scheduleSummary(runs) }, { total: 6, done: 1, failed: 1, skipped: 1, upcoming: 2, paused: 1 });
  // Подпись есть у каждого статуса, который отдаёт dayRuns.
  assert.deepEqual(Object.keys(dash.RUN_NOTES).sort(), ["delivered", "failed", "paused", "queued", "skipped", "upcoming"]);
});

test("первые шаги: порядок, следующий шаг и когда блок не показывается", () => {
  const ids = (plan) => plan.steps.map((s) => s.id);
  const empty = dash.onboardingSteps({ agents: [], projects: [], guard: { enrolled: false } }, { supervisor: { running: false } });
  // Защита раньше агента: без неё себя в доступ не вписать.
  assert.equal(ids(empty).join(" "), "supervisor guard project agent access");
  assert.equal(empty.next, "supervisor");
  assert.equal(empty.show, true);
  const midway = dash.onboardingSteps({ agents: [{ tokenSet: true, access: { allowFrom: [] } }], projects: [{}], guard: { enrolled: true } }, { supervisor: { running: true } });
  assert.equal(midway.next, "access");
  assert.equal(midway.show, true);
  const using = { agents: [{ tokenSet: true, access: { allowFrom: ["42"] } }], projects: [{}], guard: { enrolled: false } };
  const stopped = dash.onboardingSteps(using, { supervisor: { running: false } });
  assert.equal(stopped.show, false, "у того, кто уже пользуется, остановленная служба — предупреждение, а не «первые шаги»");
  assert.equal(stopped.done, false);
  assert.equal(dash.onboardingSteps(using, null).steps[0].done, false, "статуса ещё нет — шаг не засчитан");
});

test("мастер «Новый агент»: порядок шагов и понятные причины, почему дальше нельзя", () => {
  assert.equal(dash.WIZARD_STEPS.join(","), "engine,name,project,bot,access,model,review");
  const projects = [{ id: "home", name: "Дом" }];
  const ctx = { projects, accounts: { claude: { connected: true }, codex: { connected: false } } };
  const ok = { engine: "claude", purpose: "Помощник", project: "home", token: "123456789:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", users: "111111", model: "claude-opus-5-5" };
  assert.equal(dash.wizardFirstProblem(ok, ctx), null, "всё заполнено — можно создавать");

  assert.match(dash.wizardProblem("engine", { ...ok, engine: "" }, ctx), /Выберите/);
  assert.match(dash.wizardProblem("engine", { ...ok, engine: "codex" }, ctx), /подключите ChatGPT/, "неподключённый провайдер не пропускает дальше");
  assert.equal(dash.wizardProblem("engine", { ...ok, engine: "codex" }, { projects }), "", "статус аккаунтов неизвестен — не мешаем");
  assert.match(dash.wizardProblem("name", { ...ok, purpose: "   " }, ctx), /назвать/);
  assert.match(dash.wizardProblem("project", { ...ok, project: "nope" }, ctx), /Выберите проект/);
  assert.match(dash.wizardProblem("project", { ...ok, newProject: true, newProjectName: "" }, ctx), /нового проекта/);
  assert.equal(dash.wizardProblem("project", { ...ok, newProject: true, newProjectName: "Работа" }, ctx), "");
  assert.match(dash.wizardProblem("bot", { ...ok, token: "привет" }, ctx), /целиком/);
  assert.match(dash.wizardProblem("bot", { ...ok, tokenCheck: { ok: false, error: "Telegram не узнал этот токен" } }, ctx), /не узнал/);
  assert.equal(dash.wizardProblem("bot", { ...ok, tokenCheck: { ok: true, unchecked: true } }, ctx), "", "нет сети — не стена");
  assert.match(dash.wizardProblem("access", { ...ok, users: "@vasya" }, ctx), /только цифры/);
  assert.equal(dash.wizardProblem("access", { ...ok, users: "" }, ctx), "", "Claude можно завести без доступа");
  assert.match(dash.wizardProblem("access", { ...ok, engine: "codex", users: "" }, ctx), /хотя бы один/);
  assert.equal(dash.wizardUsers(" 111, 222;333 ").join("|"), "111|222|333");
  // Одно правило id для мастера и карточки «Доступ».
  assert.deepEqual(["12", "123", " 5550001 ", "1234567890123456", "@vasya", ""].map(dash.isTelegramId), [false, true, true, false, false, false]);
  assert.match(dash.wizardProblem("access", { ...ok, users: "12" }, ctx), /только цифры/);
  assert.equal(dash.wizardFirstProblem({ ...ok, token: "" }, ctx).step, "bot", "«Создать» возвращает на шаг с ошибкой");
});

test("страница не зовёт prompt(): в программе Liver (Electron) его нет — код спрашивает своё окно", () => {
  for (const file of [...appScripts(), "dash.js", "dash-agent.js", "welcome.js", "i18n.js", "chatview.js", "activity.js", "card.js", "terminals.js"]) {
    const text = read(`web-panel/public/${file}`).replace(/\/\/.*$/gm, "");
    assert.doesNotMatch(text, /(?:window\.|\b)prompt\s*\(/, `${file}: prompt()`);
  }
  assert.match(read("web-panel/public/app-guard.js"), /const code = await askCode\(/);
});

/** Правило style.css для селектора (первое, в том числе внутри @media). */
function cssRule(css, selector) {
  const m = new RegExp(`(?:^|[\\n}])\\s*${selector.replace(/[.[\]]/g, "\\$&")}\\s*\\{([^}]*)\\}`).exec(css);
  assert.ok(m, `нет правила ${selector}`);
  return m[1];
}

test("в узком окне название агента видно: сжимается и прячется id, а не имя", () => {
  const css = read("web-panel/public/style.css");
  assert.match(cssRule(css, ".nm b"), /flex: 0 0 auto/, "имя не сжимается");
  assert.match(cssRule(css, ".nm .id"), /flex: 0 1 auto/, "сжимается id");
  const medium = /@media \(max-width: 1340px\) \{([\s\S]*?)\n\}/.exec(css)?.[1] ?? "";
  assert.match(medium, /\.row > \.nm \.id \{ display: none; \}/, "в средней ширине id спрятан");
  // «простаивает с вчера 23:59» помещается в колонку состояния: в полной таблице, в средней
  // ширине, в узкой и рядом с карточкой агента.
  assert.equal((css.match(/minmax\(160px, 1\.3fr\) 190px/g) ?? []).length, 4);
});

test("ящик «Работа агента» не закрывает сообщения и не укорачивает боковое меню; его строка — одной высоты", () => {
  const css = read("web-panel/public/style.css");
  const zIndex = (rule) => Number(/z-index:\s*(\d+)/.exec(rule)?.[1]);
  const dock = cssRule(css, ".term-dock");
  const toast = cssRule(css, ".toast");
  assert.match(toast, /bottom: calc\(24px \+ var\(--term-dock, 0px\)\)/, "сообщение — над ящиком");
  assert.ok(zIndex(toast) > zIndex(dock), "и поверх него");
  // Меню — во всю высоту окна, ящик — справа от него (макет D, docs/ЭКСПЛУАТАЦИЯ.md).
  assert.match(cssRule(css, ".side"), /bottom: 0;/, "боковое меню не укорачивается ящиком");
  assert.doesNotMatch(cssRule(css, ".side"), /--term-dock/);
  assert.match(dock, /left: var\(--side-w\); right: 0; bottom: 0;/, "ящик — справа от меню");
  assert.match(cssRule(css, ".term-bar"), /height: 40px;[^}]*overflow: hidden/);
  // Высота свёрнутого ящика в terminals.js — та же, что в style.css.
  const collapsed = /\.term-dock\.collapsed \{ height: (\d+)px; \}/.exec(css)?.[1];
  assert.match(read("web-panel/public/terminals.js"), new RegExp(`const COLLAPSED_HEIGHT = ${collapsed};`));
  // Выбранный агент — чёрной чертой слева (класс selected, а не sel: .sel — выбор проекта).
  assert.match(cssRule(css, ".agent-row.selected"), /box-shadow: inset 3px 0 0 var\(--ink\)/);
  assert.match(read("web-panel/public/app-overview.js"), /row\.id === selection\.agent \? " selected" : ""/);
  // Прежних вкладок, групп проектов и плашки замка нет ни в стилях, ни в коде.
  for (const gone of [".term-tab", ".term-group", ".term-lock {", ".term-lock,", "term-tabs"]) assert.ok(!css.includes(gone), `style.css: ${gone}`);
});

test("ящик рисует подписи после загрузки словаря, а не ключами", () => {
  const terminals = read("web-panel/public/terminals.js");
  // Элементы ящика создаются при загрузке скрипта, когда словаря ещё нет: без подписей.
  const created = terminals.split("\n").filter((line) => /^\s*const (handle|bar|feedBox|body|foot) = h\(/.test(line));
  assert.equal(created.length, 5);
  for (const line of created) assert.doesNotMatch(line, /\bt\(/, line.trim());
  assert.match(terminals, /function paintBar\(\) \{\s*if \(!ready\) return;/, "строка ящика — только со словарём");
  assert.match(terminals, /function paint\(\) \{\s*if \(!ready\) return;/);
  assert.match(terminals, /i18nReady\.then\(\(\) => \{\s*ready = true;\s*poll\(\);\s*\/\/[^\n]*\n\s*window\.LiverPolls\.every\(POLL_MS, poll\);/, "опрос — когда словарь загружен");
  assert.match(read("web-panel/public/app-i18n.js"), /translateStatic\(\);\s*i18nLoaded\(\);/);
});

test("ящик: печать под кодом — строка с объяснением и «Ввести код» у места ввода; где открывать агентов — в «Настройках»; пустой экран — с пояснением", () => {
  const terminals = read("web-panel/public/terminals.js");
  assert.match(terminals, /"data-act": "code", onclick: \(e\) => unlockTyping\(e\.currentTarget\) \}, t\("drawer\.enter_code"\)/, "замок — кнопка «Ввести код»");
  assert.match(terminals, /class: "term-lock-row" \}[\s\S]{0,200}t\("drawer\.locked_title"\)[^\n]*t\("drawer\.locked_text"\)/, "и объяснение рядом");
  assert.match(terminals, /askCode\(t\("terminal\.code_prompt"\)\)[\s\S]*api\("POST", "\/api\/elevate"/, "код открывает печать");
  assert.doesNotMatch(terminals, /term-lock"|typing_locked/, "прежней плашки «Печать — по коду» в строке нет");
  assert.doesNotMatch(terminals, /consoles-mode/, "переключатель режима — не в ящике");
  assert.match(read("web-panel/public/app-settings.js"), /api\("PUT", "\/api\/consoles-mode"/, "он в «Настройках»");
  assert.match(terminals, /t\("terminal\.blank"\)/, "пустая консоль — не белое поле");
  // «Сказать агенту»: текст, потом Enter, тем же входом консоли и под тем же кодом.
  assert.match(terminals, /await withCode\(\(\) => send\(text\), "terminal\.code_prompt"\);\s*await new Promise\(\(r\) => setTimeout\(r, 200\)\);\s*await send\("\\r"\);/);
});

test("выбор агента — один, в адресе обзора; ящик его только читает: show(id, { chat }), своих вкладок и выбора агента у ящика нет", () => {
  const sel = (hash) => JSON.parse(JSON.stringify(dash.selectionFromHash(hash)));
  assert.deepEqual(sel("#/"), { agent: "", chat: "" });
  assert.deepEqual(sel(""), { agent: "", chat: "" });
  assert.deepEqual(sel("#/?agent=shop-bot"), { agent: "shop-bot", chat: "" });
  assert.deepEqual(sel("#/?agent=shop-bot&chat=dm-42"), { agent: "shop-bot", chat: "dm-42" });
  assert.deepEqual(sel("#/?chat=dm-42"), { agent: "", chat: "" }, "чат без агента — не выбор");
  assert.deepEqual(sel("#/?agent=..%2Fx&chat=dm-1"), { agent: "", chat: "" }, "id не по правилам — не выбор");
  assert.deepEqual(sel("#/?agent=a&chat=..%2F"), { agent: "a", chat: "" });
  assert.deepEqual(sel("#/timers?agent=a"), { agent: "", chat: "" }, "на других страницах выбора нет");
  assert.deepEqual(sel("#/agent/shop-bot"), { agent: "shop-bot", chat: "", page: true }, "на странице агента выбран он");
  assert.equal(dash.selectionHash({ agent: "shop-bot" }), "#/?agent=shop-bot");
  assert.equal(dash.selectionHash({ agent: "shop-bot", chat: "grp-7" }), "#/?agent=shop-bot&chat=grp-7");
  assert.equal(dash.selectionHash({}), "#/");
  for (const s of [{ agent: "a-1" }, { agent: "a-1", chat: "dm-5" }]) assert.deepEqual(sel(dash.selectionHash(s)), { chat: "", ...s }, "туда и обратно");

  const terminals = read("web-panel/public/terminals.js").replace(/\/\/.*$/gm, "");
  assert.match(terminals, /window\.LiverDock = \{ show, expand, embed, activity, snapshot, restore \};/, "у ящика один вход выбора — show; expand только разворачивает, embed — место в окне до 720 px, activity — «сейчас» для карточки, snapshot/restore — возврат на обзор как был");
  assert.doesNotMatch(/function expand\([^)]*\) \{([\s\S]*?)\n  \}/.exec(terminals)?.[1] ?? "x", /sel\b|LiverSelection/, "expand не меняет выбор");
  assert.doesNotMatch(/function embed\([^)]*\) \{([\s\S]*?)\n  \}/.exec(terminals)?.[1] ?? "x", /sel\b|LiverSelection/, "embed не меняет выбор");
  assert.match(terminals, /function show\(agentId, \{ chat = "" \} = \{\}\)/);
  assert.doesNotMatch(terminals, /role: "tab|tablist|term-tab/, "вкладок нет");
  assert.doesNotMatch(terminals, /localStorage[^\n]*(agent|tab)/i, "ящик не помнит своего агента");
  assert.doesNotMatch(terminals, /\.terminals\.map\(/, "списка консолей на выбор нет");
  const app = appCode().replace(/\/\/.*$/gm, "");
  assert.equal((app.match(/LiverDock\.show\(/g) ?? []).length, 1, "код страницы зовёт ящик в одном месте");
  assert.match(app, /function applySelection\(\) \{[\s\S]*?window\.LiverDock\.show\(selection\.agent, \{ chat: selection\.chat \}\);/);
  assert.match(app, /const open = row\.registry \? \(\) => toggleSelection\(row\.id\)/, "щелчок по строке выбирает агента");
  assert.match(app, /e\.key !== "Escape"[\s\S]{0,500}escapeStep\([\s\S]{0,300}LiverCard\.close\(\);\s*else if \(step === "clear"\) clearSelection\(\);/, "Esc: сначала карточка, потом выбор");
  assert.equal((app.match(/LiverCard\?\.show\(/g) ?? []).length, 1, "карточку выбор открывает в одном месте");
  assert.match(app, /function applySelection\(\) \{\s*selection = readSelection\(\);\s*[^\n]*\n\s*window\.LiverCard\?\.show\(routePathOf\(\) === "\/" \? selection : \{ agent: "", chat: "" \}\);/,
    "карточка — только на обзоре и до проверки «выбор не изменился»: смена страницы её закрывает");
  assert.match(app, /if \(routePathOf\(\) === "\/" && routePath === "\/"\) \{ applySelection\(\); return; \}/, "смена выбора не перерисовывает обзор");
  assert.match(app, /navigate\(`\/agent\/\$\{row\.id\}`\)/, "страница агента — кнопкой настроек");
});

test("ящик: чья консоль и почему её нет; лента — шаги под ходом, сбой и лимит заметно; свёрнутая строка — что нужно владельцу", () => {
  const list = { supported: true, platform: "win32", mode: "liver", terminals: [
    { id: "login-claude", kind: "login", agentId: "" },
    { id: "claude-a", kind: "claude", agentId: "a" },
    { id: "codex-c", kind: "codex", agentId: "c" },
    { id: "claude-p", kind: "claude", agentId: "p", perChat: true },
  ] };
  const con = (agent, l = list) => JSON.parse(JSON.stringify(dash.drawerConsole(l, agent)));
  assert.deepEqual(con({ id: "a", alive: true }), { id: "claude-a", reason: "", readOnly: false, router: "" });
  assert.deepEqual(con({ id: "c", alive: true }), { id: "codex-c", reason: "", readOnly: false, router: "" }, "Codex на Windows — с вводом");
  assert.equal(con({ id: "c", alive: true }, { ...list, platform: "linux" }).readOnly, true, "Codex на Linux и macOS — только смотреть");
  assert.deepEqual(con({ id: "p", perChat: true, alive: true }), { id: "", reason: "per_chat", readOnly: true, router: "claude-p" }, "«сессия на чат»: печатать некуда, роутер — по ссылке");
  assert.deepEqual(con({ id: "q", perChat: true, alive: true }), { id: "", reason: "per_chat", readOnly: true, router: "" });
  assert.equal(con({ id: "z", alive: false }).reason, "asleep");
  assert.equal(con({ id: "z", alive: true }, { ...list, mode: "terminal" }).reason, "outside_wt", "Windows Terminal");
  assert.equal(con({ id: "z", alive: true }, { ...list, platform: "darwin" }).reason, "elsewhere");
  assert.equal(con({ id: "z", alive: true }, { ...list, supported: false }).reason, "unsupported");
  assert.equal(con({ id: "", alive: true }).id, "", "консоль входа — не консоль агента");
  // Подписи причин есть на всех языках.
  for (const lang of ["ru", "en"]) {
    const tr = translator(lang);
    for (const reason of ["per_chat", "asleep", "elsewhere", "unsupported"]) assert.ok(tr.has(`drawer.console_${reason}`), `${lang}: drawer.console_${reason}`);
    assert.ok(tr.has("terminal.mode_outside_wt"));
    for (const size of ["low", "half", "full"]) assert.ok(tr.has(`drawer.size_${size}`), `${lang}: drawer.size_${size}`);
    for (const kind of dash.ACTIVITY_KINDS) assert.ok(tr.has(`activity.kind.${kind}`), `${lang}: activity.kind.${kind}`);
  }
  assert.deepEqual([...dash.ACTIVITY_KINDS], ["turn", "step", "in", "out", "error", "limit", "system"]);

  const seen = new Set();
  const first = dash.activityRows([
    { id: 1, kind: "turn", text: "пишет Анна", turn: "t1" },
    { id: 2, kind: "step", text: "смотрит menu.md", turn: "t1" },
    { id: 3, kind: "limit", text: "лимит", turn: "t1" },
    { id: 4, kind: "step", text: "без хода" },
    { id: 5, kind: "weird", text: "?" },
  ], seen);
  assert.deepEqual(JSON.parse(JSON.stringify(first.map((r) => [r.kind, r.nested, r.alert, r.label]))), [
    ["turn", false, false, "activity.kind.turn"], ["step", true, false, "activity.kind.step"], ["limit", true, true, "activity.kind.limit"],
    ["step", false, false, "activity.kind.step"], ["system", false, false, "activity.kind.system"],
  ]);
  assert.equal(dash.activityRows([{ kind: "out", text: "ответил", turn: "t1" }], seen)[0].nested, true, "ход из прежнего опроса — шаг всё равно под ним");
  assert.equal(dash.activityRows([{ kind: "out", text: "ответил", turn: "t9" }], seen)[0].nested, false, "ход не показан — не под ним");

  const entries = [{ kind: "turn", turn: 1 }, { kind: "error", text: "упало", time: "t" }, { kind: "step" }];
  assert.equal(dash.activityAlert(entries)?.text, "упало", "сбой текущего хода — владельцу");
  assert.equal(dash.activityAlert([...entries, { kind: "turn", turn: 2 }, { kind: "step" }]), null, "новый ход снимает прежний сбой");
  assert.equal(dash.activityAlert([]), null);

  const sum = (x) => JSON.parse(JSON.stringify(dash.drawerSummary(x)));
  assert.deepEqual(sum({ selected: true, alert: { time: "T", text: "лимит" }, now: { text: "думает" } }), { tone: "alert", time: "T", text: "лимит", action: "details" });
  assert.deepEqual(sum({ selected: true, now: { text: "думает", since: "S" } }), { tone: "now", text: "думает", since: "S" });
  assert.deepEqual(sum({ selected: true }), { tone: "quiet" });
  assert.deepEqual(sum({ attention: [{ id: "a", name: "А" }, { id: "b", name: "Б" }] }), { tone: "attention", count: 2, first: { id: "a", name: "А" }, action: "show" });
  assert.deepEqual(sum({}), { tone: "pick" });
  assert.deepEqual(sum({ selected: true, attention: [{ id: "a" }] }), { tone: "quiet" }, "у выбранного — его дела, не чужие");
});

test("лента «Что происходит»: опрос с after=<курсор>, reset заменяет, 404 — пояснение, а «Консоль» работает", () => {
  const activity = read("web-panel/public/activity.js");
  assert.match(activity, /`\/api\/agents\/\$\{encodeURIComponent\(agentId\)\}\/activity\$\{query \? `\?\$\{query\}` : ""\}`/);
  assert.match(activity, /cursor !== null \? `after=\$\{encodeURIComponent\(cursor\)\}` : ""/);
  assert.match(activity, /chat \? `chat=\$\{encodeURIComponent\(chat\)\}` : ""/);
  assert.match(activity, /const replace = cursor === null \|\| Boolean\(data\?\.reset\);/);
  assert.match(activity, /if \(error\.status === 404\) \{\s*state = "unavailable";/);
  assert.match(activity, /t\("activity\.unavailable"\)/);
  assert.match(read("web-panel/public/app-api.js"), /error\.status = response\.status;/, "api() отдаёт код ответа");
  const terminals = read("web-panel/public/terminals.js");
  assert.match(terminals, /const FEED_FAST_MS = 2000;/, "пока ленту видно — раз в 2 с");
  assert.match(terminals, /window\.LiverPolls\.every\(FEED_FAST_MS, \(\) => \{\s*if \(!feed\) return;/, "скрытое окно не спрашивает: опрос страницы (polls.js)");
  // Консоль от ленты не зависит: её кнопка недоступна только без консоли.
  assert.match(terminals, /"data-view": "console", "aria-pressed": pressed\(v === "console"\), disabled: !c\.con\.id,/);
});

test("консоль в окне: отчёты фокуса и мыши не ввод человека и не повод спрашивать код", () => {
  const E = String.fromCharCode(27);
  // Агент (Claude Code) включает отчёты фокуса: окно слало бы ESC [ I / ESC [ O на каждое
  // переключение окна, а панель приняла бы это за печать и спросила код 2FA.
  assert.deepEqual(JSON.parse(JSON.stringify(dash.viewerModes([1004]))), { blocked: [1004], allowed: [] });
  assert.deepEqual(JSON.parse(JSON.stringify(dash.viewerModes([1000, [1006], 25]))), { blocked: [1000, 1006], allowed: [25] }, "смешанный набор: курсор остаётся");
  assert.deepEqual(JSON.parse(JSON.stringify(dash.viewerModes([1049, 2004]))), { blocked: [], allowed: [1049, 2004] }, "второй экран и вставка — как есть");
  assert.equal(dash.stripTerminalReports(`${E}[I${E}[O`), "");
  assert.equal(dash.stripTerminalReports(`a${E}[<0;12;5Mb${E}[<0;12;5m`), "ab");
  assert.equal(dash.stripTerminalReports(`${E}[M !!x`), "x");
  assert.equal(dash.stripTerminalReports(`${E}[A${E}[200~текст${E}[201~\r`), `${E}[A${E}[200~текст${E}[201~\r`, "стрелки, вставка и Enter остаются");
  const terminals = read("web-panel/public/terminals.js");
  assert.match(terminals, /registerCsiHandler\(\{ prefix: "\?", final \}/, "режимы отчётов окно не включает");
  assert.match(terminals, /stripTerminalReports\(data\)/);
  assert.match(terminals, /human \? withCode\(send, "terminal\.code_prompt"\) : send\(\)/, "код — только на нажатие или вставку человека");
});

test("разговоры чатов: какой чат показать и как подписать запись; разговор — окном со страницы агента", () => {
  const chats = [
    { key: "dm-7", lastActivity: "2026-12-01T12:00:00.000Z" },
    { key: "grp-1", lastActivity: "2026-12-01T13:00:00.000Z" },
    { key: "dm-42", owner: true, lastActivity: "2026-12-01T09:00:00.000Z" },
  ];
  assert.equal(dash.chatDefault(chats, ""), "dm-42", "по умолчанию — личка владельца");
  assert.equal(dash.chatDefault(chats, "dm-7"), "dm-7", "выбранный чат остаётся");
  assert.equal(dash.chatDefault(chats, "dm-gone"), "dm-42", "пропавший — снова по умолчанию");
  assert.equal(dash.chatDefault(chats.filter((c) => !c.owner), ""), "grp-1", "без лички владельца — самый свежий");
  assert.equal(dash.chatDefault([], "dm-7"), "");
  const ru = translator("ru");
  for (const [entry, cls] of [
    [{ role: "user", kind: "text" }, "in"], [{ role: "assistant", kind: "reply" }, "reply"], [{ role: "assistant", kind: "tool" }, "tool"],
    [{ role: "user", kind: "result" }, "result"], [{ role: "user", kind: "result", error: true }, "err"], [{ role: "assistant", kind: "thinking" }, "thinking"],
    [{ role: "assistant", kind: "error" }, "err"], [{ role: "system", kind: "system" }, "system"], [{ role: "x", kind: "y" }, "system"],
  ]) {
    const view = dash.chatEntryView(entry);
    assert.equal(view.cls, cls, JSON.stringify(entry));
    assert.ok(ru.has(view.key), `подпись ${view.key} есть в словаре`);
  }
  // Разговор чата — окном «Смотреть разговор» со страницы агента; ящик внизу показывает
  // работу чата лентой, без своего списка чатов.
  assert.match(read("web-panel/public/app-agent.js"), /window\.ChatView\.openDialog\(/, "разговор — из карточки «Чаты»");
  assert.doesNotMatch(read("web-panel/public/terminals.js"), /ChatView/, "ящик не держит своих чатов");
  assert.match(read("web-panel/public/chatview.js"), /const POLL_MS = 2000;/);
});

test("«с какого времени»: точное, примерное и честное «с ?» вместо времени запуска панели", () => {
  const view = (entry) => ({ ...dash.sinceView(entry) }); // объект из песочницы страницы — в свой
  assert.deepEqual(view({ state: "idle", since: "2026-12-29T07:10:00.000Z", sinceApprox: false }), { kind: "exact", time: "2026-12-29T07:10:00.000Z" });
  assert.deepEqual(view({ state: "sleeping", since: "2026-12-29T06:00:00.000Z", sinceApprox: true }), { kind: "approx", time: "2026-12-29T06:00:00.000Z" });
  assert.deepEqual(view({ state: "working", since: null, sinceApprox: true }), { kind: "unknown", time: null });
  assert.deepEqual(view({ state: "working", since: "вчера" }), { kind: "unknown", time: null });
  assert.deepEqual(view(null), { kind: "", time: null });
  // Строка обзора и карточка берут подпись из одного места (sinceText), не собирают её сами.
  assert.match(read("web-panel/public/app-overview.js"), /const since = sinceText\(entry\);/);
  assert.doesNotMatch(read("web-panel/public/app-overview.js"), /common\.since/);
});

test("«Только не спящие»: в списке — агенты с живой сессией; переключатель помнится и сам подписан", () => {
  const states = JSON.parse(read("console-core/agent-states.json")).states.map((s) => s.code);
  for (const code of dash.ASLEEP_STATES) assert.ok(states.includes(code), `в каталоге нет состояния ${code}`);
  for (const code of ["working", "idle", "online", "starting", "limit", "api-stall", "need-login", "queued", "permission-wait"]) assert.equal(dash.isAwake(code), true, code);
  for (const code of ["sleeping", "reserve", "disabled", "crashed"]) assert.equal(dash.isAwake(code), false, code);
  assert.equal(dash.isAwake(undefined), false);
  // «Сессия на чат»: роутер жив всегда и «простаивает» — не спит агент, только если проснулся чат.
  const chat = (state) => ({ key: `dm-${state}`, state });
  assert.equal(dash.isAwake({ state: "idle", chats: [chat("sleeping"), chat("sleeping")] }), false, "все чаты спят — агент спит");
  assert.equal(dash.isAwake({ state: "idle", chats: [] }), false, "чатов нет — будить в списке некого");
  assert.equal(dash.isAwake({ state: "idle", chats: [chat("sleeping"), chat("idle")] }), true);
  assert.equal(dash.isAwake({ state: "working", chats: [chat("working")] }), true);
  assert.equal(dash.isAwake({ state: "idle", chats: null }), true, "агент с одной сессией — по своему состоянию");
  assert.equal(dash.isChatAwake(chat("sleeping")), false);
  const app = read("web-panel/public/app-overview.js");
  assert.match(app, /dash\.awakeOnly && !AgentDash\.isAwake\(row\.entry\)/, "фильтр строк учитывает переключатель и чаты агента");
  assert.match(app, /localStorage\.setItem\(AWAKE_KEY/, "выбор помнится в браузере");
  assert.match(app, /dash\.awakeOnly \? all\.filter\(\(chat\) => AgentDash\.isChatAwake\(chat\)\)/, "спящие чаты под агентом прячутся");
  assert.match(app, /role: "switch", "aria-checked"/, "переключатель доступен с клавиатуры и экранному чтецу");
  assert.match(app, /asleep = rows\.filter\(\(row\) => !AgentDash\.isAwake\(row\.entry\)\)/, "число у переключателя — сколько агентов он скроет");
  for (const lang of ["ru", "en"]) {
    const web = JSON.parse(read(`locales/${lang}/web.json`));
    assert.ok(web["dash.awake_only"] && web["dash.awake_hint"], `подписи переключателя в ${lang}`);
  }
});

test("карточка агента: вкладки с «Историей» у всех движков, Esc — сначала карточка, потом выбор; раскладка по ширине и колонки таблицы", () => {
  const tabs = (agent) => JSON.parse(JSON.stringify(dash.cardTabs(agent)));
  assert.deepEqual(tabs({ engine: "claude" }), [{ id: "overview" }, { id: "chat", view: "messages" }, { id: "timers" }, { id: "history" }]);
  assert.deepEqual(tabs({ engine: "claude", chatRouting: { mode: "per-chat" } })[1], { id: "chat", view: "chats" }, "«сессия на чат» — разговоры чатов");
  assert.deepEqual(tabs({ engine: "codex", chatRouting: { mode: "per-chat" } })[1], { id: "chat", view: "chats" }, "у Codex «сессия на чат» — поток на чат");
  assert.deepEqual(tabs({ engine: "codex", chatRouting: { mode: "shared" } })[1], { id: "chat", view: "messages" });
  assert.equal(tabs({ engine: "codex" }).at(-1).id, "history", "«История» — у обоих движков");
  for (const lang of ["ru", "en"]) {
    const tr = translator(lang);
    for (const { id } of tabs({ engine: "claude" })) assert.ok(tr.has(`card.tab.${id}`), `${lang}: card.tab.${id}`);
  }

  assert.equal(dash.escapeStep({ cardOpen: true, selected: true }), "close-card", "первый Esc закрывает карточку");
  assert.equal(dash.escapeStep({ cardOpen: false, selected: true }), "clear", "второй — снимает выбор");
  assert.equal(dash.escapeStep({}), "");

  const lay = (w, wide) => JSON.parse(JSON.stringify(dash.cardLayout(w, { wide })));
  assert.deepEqual(lay(1600), { mode: "beside", canWiden: true, wide: false, hide: ["engine", "timers"] });
  assert.deepEqual(lay(1440).mode, "beside");
  assert.deepEqual(lay(1180), { mode: "narrow", canWiden: true, wide: false, hide: ["last_message", "engine", "timers", "actions"] }, "1180 px: «агент · состояние»");
  assert.deepEqual(lay(1180, true).hide, ["status", "last_message", "engine", "timers", "actions"], "«Шире» — одни имена");
  assert.deepEqual(lay(900, true), { mode: "overlay", canWiden: false, wide: false, hide: [] }, "≤900 px — поверх списка, «Шире» нет");
  assert.equal(lay(700).mode, "sheet");
  assert.equal(lay(760).mode, "overlay", "окно на половину экрана — карточка поверх списка");

  // Те же границы и колонки — в style.css: колонка → ячейка строки и номер заголовка.
  const css = read("web-panel/public/style.css");
  const CELL = { status: [".st-cell", 2], last_message: [".when", 3], engine: [".eng", 4], timers: [".tm-cell", 5], actions: [".acts", 6] };
  const media = (q) => css.split(`@media ${q} {`).slice(1).map((part) => part.split(/\n\}/)[0]).join("\n");
  for (const [q, width] of [["(min-width: 1440px)", 1600], ["(min-width: 901px) and (max-width: 1439px)", 1180]]) {
    const block = media(q);
    assert.ok(block, `нет @media ${q}`);
    for (const [col, [cell, n]] of Object.entries(CELL)) {
      const hidden = dash.cardLayout(width).hide.includes(col);
      assert.equal(block.includes(`body.sp-open .row > ${cell}`), hidden, `${q}: ${col}`);
      assert.equal(block.includes(`body.sp-open .hd > :nth-child(${n})`), hidden, `${q}: заголовок ${col}`);
    }
  }
  assert.match(media("(min-width: 901px)"), /body\.sp-wide \.row:not\(\.hd\) > :not\(\.nm\)/, "«Шире» — одни имена");
  assert.match(media("(max-width: 900px)"), /\.agent-card \{ left: var\(--side-w\); width: auto;/, "≤900 px — поверх списка");
  assert.match(media("(max-width: 720px)"), /\.agent-card \{ top: 0; left: 0; z-index: 50; \}/, "≤720 px — лист во весь экран");
  // Карточка кончается над ящиком и его строку не закрывает; рядом с ней ящик не выше «Пониже».
  const card = cssRule(css, ".agent-card");
  assert.match(card, /bottom: var\(--term-dock, 0px\)/);
  assert.ok(Number(/z-index: (\d+)/.exec(card)[1]) < Number(/z-index:\s*(\d+)/.exec(cssRule(css, ".term-dock"))[1]), "строка ящика — поверх карточки");
  const term = read("web-panel/public/terminals.js");
  assert.doesNotMatch(css + term, /dock-full/, "«Весь экран» карточку не прячет: рядом с ней ящик не выше «Пониже»");
  assert.match(term, /const capped = \(\) => !host && !phone\(\) && document\.body\.classList\.contains\("sp-open"\);/);
  assert.match(term, /const heightPx = \(\) => \(capped\(\) \? Math\.min\(sizePx\(size\), sizePx\("low"\)\) : sizePx\(size\)\);/);
  assert.match(term, /let size = localStorage\.getItem\(SIZE_KEY\) \|\| "low";/, "по умолчанию — «Пониже»");
});

test("окно до 720 px: последняя вкладка карточки — «Работа», ящик переезжает в неё, отдельной полосы на обзоре нет; в окне шире — как было", () => {
  const tabs = (agent, opts) => JSON.parse(JSON.stringify(dash.cardTabs(agent, opts)));
  for (const agent of [{ engine: "claude" }, { engine: "claude", chatRouting: { mode: "per-chat" } }, { engine: "codex" }]) {
    assert.deepEqual(tabs(agent, { phone: true }), [...tabs(agent), { id: "work" }], "лист — те же вкладки и «Работа» последней");
    assert.ok(!tabs(agent).some((x) => x.id === "work"), "в окне шире 720 px «Работы» нет: ящик внизу");
  }
  for (const lang of ["ru", "en"]) for (const key of ["card.tab.work", "card.now_work", "card.chat_actions"]) assert.ok(translator(lang).has(key), `${lang}: ${key}`);
  const code = read("web-panel/public/card.js").replace(/\/\/.*$/gm, "");
  // Граница — та же, что у раскладки sheet: карточка решает, где ящик.
  assert.match(code, /const phone = layout\.mode === "sheet";\s*if \(!visible \|\| !phone\) window\.LiverDock\?\.embed\(null\);/);
  // Поток консоли — только пока «Работа» на виду (на «Обзоре» листа он не нужен).
  assert.match(code, /if \(phone\) window\.LiverDock\?\.embed\(panels\.work, \{ shown: tab === "work" \}\);/);
  assert.match(code, /window\.AgentDash\.cardTabs\(row\.registry, \{ phone \}\)/);
  assert.match(code, /work: h\("div", \{ class: "ac-panel ac-work", role: "tabpanel", id: "ac-p-work"/);
  const term = read("web-panel/public/terminals.js").replace(/\/\/.*$/gm, "");
  assert.match(term, /const phone = \(\) => window\.AgentDash\.cardLayout\(window\.innerWidth\)\.mode === "sheet";/);
  assert.match(term, /const phoneOverview = \(\) => phone\(\) && routePathOf\(\) === "\/";/);
  assert.match(term, /const dockRoute = \(\) => \{ const path = routePathOf\(\); return path === "\/" \|\| path\.startsWith\("\/agent\/"\); \};/, "ящик — только на обзоре и странице агента");
  assert.match(term, /dock\.hidden = !c\.special && \(!hasAgents \|\| !dockRoute\(\) \|\| \(!host && phone\(\)\)\);/, "в окне до 720 px полосы нет ни на одной странице; консоль входа — везде");
  assert.match(term, /if \(host\) addChildren\(host, dock\); else spot\.after\(dock\);/, "один ящик переезжает, второй не создаётся");
  assert.match(term, /v === "console" && \(!host \|\| hostShown\)/, "скрытая «Работа» не тянет поток консоли");
  assert.match(term, /"--term-dock", dock\.hidden \|\| host \? "0px"/, "во вкладке ящик места внизу не занимает");
  assert.match(term, /if \(phoneOverview\(\) && window\.LiverCard\?\.showWork\(\)\)/, "«Развернуть» в окне до 720 px — вкладка «Работа»");
  const css = read("web-panel/public/style.css");
  assert.match(cssRule(css, ".term-dock.embedded"), /position: relative; inset: auto;/, "во вкладке — не поверх окна");
  assert.ok(css.indexOf(".term-dock.embedded {") > css.indexOf(".term-dock:not(.collapsed) { top: 0;"), "правило вкладки — после правила полосы для окна до 720 px");
});

test("действия чата «сессии на чат»: одни на странице агента, в строке таблицы и в «Переписке» карточки", () => {
  const ids = (state) => JSON.parse(JSON.stringify(dash.chatActions({ key: "dm-1", state }).map((a) => a.id)));
  assert.deepEqual(ids("loop-paused"), ["chat-resume-loop", "chat-restart", "chat-reset-context"]);
  assert.deepEqual(ids("isolation-blocked"), ["chat-restart", "chat-reset-context"]);
  for (const st of ["working", "idle", "permission-wait"]) assert.deepEqual(ids(st), ["chat-stop", "chat-restart", "chat-reset-context"], st);
  assert.deepEqual(ids("sleeping"), ["chat-restart", "chat-reset-context"]);
  assert.equal(dash.chatActions({ state: "isolation-blocked" })[0].primary, true, "перезапуск после изоляции — главная кнопка");
  const reset = dash.chatActions({ state: "idle" }).at(-1);
  assert.deepEqual({ ...reset }, { id: "chat-reset-context", ghost: true, danger: true, confirm: "chat.reset_confirm" }, "сброс — с вопросом");
  // Все — действия пульта со значением-чатом (console-core/panel-actions.json).
  const actions = JSON.parse(read("console-core/panel-actions.json"));
  const known = new Set((actions.actions ?? actions).map((a) => a.id));
  for (const st of AGENT_STATES.map((s) => s.code)) for (const a of dash.chatActions({ state: st })) assert.ok(known.has(a.id), `${st}: ${a.id}`);
  const app = read("web-panel/public/app-overview.js");
  assert.match(app, /function chatButtons\(agentKey, chat\) \{\s*return AgentDash\.chatActions\(chat\)\.map\(\(a\) => actionButton\(a\.id, agentKey, \{ value: chat\.key,/, "страница и таблица — из общего списка");
  const card = read("web-panel/public/card.js").replace(/\/\/.*$/gm, "");
  assert.match(card, /setChildren\(chatActs, \.\.\.chatButtons\(row\.entry\.key, item\)\)/, "карточка — те же кнопки и запросы");
  assert.match(card, /const key = sel\.chat \|\| chat\?\.current \|\| "";/, "для показанного чата");
  assert.match(card, /fleet\?\.supervisor\.running/, "без службы кнопок нет, как на странице");
  assert.match(read("web-panel/public/chatview.js"), /onShow\?\.\(current\)/, "окно чатов сообщает показанный чат");
});

test("карточка агента читает общий выбор, не держит своего; чат выбирают в «Переписке», ящик идёт следом", () => {
  const cardJs = read("web-panel/public/card.js");
  const code = cardJs.replace(/\/\/.*$/gm, "");
  assert.match(code, /window\.LiverCard = \{ show, close, reopen, refresh, openChat, showWork, snapshot, restore, isOpen: \(\) => visible \};/);
  assert.doesNotMatch(code, /location\.hash|history\.(push|replace)State/, "адрес меняет только app.js");
  assert.doesNotMatch(code, /localStorage[^\n]*(agent|chat|tab)/i, "карточка не помнит своего агента");
  assert.doesNotMatch(code, /LiverDock\.show/, "ящику выбор передаёт только app.js");
  // Доступность: настоящие вкладки и фокус в карточку и обратно на строку.
  assert.match(code, /role: "tab", id: `ac-t-\$\{id\}`, "aria-controls": `ac-p-\$\{id\}`, "aria-selected":/);
  assert.match(code, /class: "ac-tabs", role: "tablist"/);
  assert.match(code, /role: "tabpanel"/);
  assert.match(code, /tabsEl\.querySelector\('\[aria-selected="true"\]'\)\?\.focus\(/, "фокус — в карточку");
  assert.match(code, /function close\(\) \{[\s\S]*?\.agent-row\[data-id=[\s\S]*?\.focus\(/, "и обратно на строку");
  // «Переписка»: ChatView как есть, выбор чата — в общий выбор; ящик чат не выбирает.
  assert.match(code, /window\.ChatView\.create\(\{ agentId: row\.id, selected: sel\.chat, onSelect: \(k\) => window\.LiverSelection\?\.select\(row\.id, \{ chat: k \}\), onShow: \(\) => paintChatActs\(\), actions: chatActs \}\)/);
  assert.match(code, /window\.AgentActivity\.create\(\{ agentId: row\.id, kinds: \["in", "out"\]/, "у остальных — сообщения из ленты");
  const terminals = read("web-panel/public/terminals.js");
  assert.doesNotMatch(terminals, /term-chat|drawer\.all_chats|drawer\.chat"/, "выбора чата в ящике нет");
  assert.doesNotMatch(read("web-panel/public/style.css"), /\.term-chat/);
  for (const lang of ["ru", "en"]) assert.ok(!translator(lang).has("drawer.all_chats"), `${lang}: прежняя подпись удалена`);
  // Лента ящика: у сообщения — «→ в Переписке», он открывает карточку на «Переписке».
  assert.match(terminals, /onOpenChat: \(key\) => window\.LiverCard\?\.openChat\(agentId, key\)/);
  assert.match(read("web-panel/public/activity.js"), /onOpenChat && \(r\.kind === "in" \|\| r\.kind === "out"\)/);
  assert.equal(dash.activityRows([{ kind: "in", text: "x", chat: "dm-1" }])[0].chat, "dm-1", "строке ленты известен её чат");
  // «Журнал» строки агента реестра — карточка и ящик на «Что происходит»; без реестра — прежнее окно.
  const app = appCode();
  assert.match(app, /const showLog = row\.registry \? \(\) => openAgentWork\(row\.id\) : \(\) => openLog\(row\.key, row\.name\);/);
  assert.match(app, /function openAgentWork\(id\) \{\s*window\.LiverCard\?\.reopen\(\{ work: true \}\);\s*selectAgent\(id\);\s*window\.LiverDock\?\.expand\("activity"\);/);
  // «Сейчас» — из ленты ящика, «ход виден внизу ↓» разворачивает его; действия — те же, что в пульте.
  assert.match(code, /addEventListener\("liver:activity"/);
  assert.match(code, /onclick: \(\) => window\.LiverDock\?\.expand\("activity"\) \}, t\(layoutNow\(\)\.mode === "sheet" \? "card\.now_work" : "card\.now_below"\)/);
  assert.match(code, /\.\.\.cardActions\(entry, row\.disabled\)/);
  assert.match(code, /noticeBlock\(item, row\)[\s\S]*fixButton\(item, row\)|fixButton\(item, row\)[\s\S]*noticeBlock\(item, row\)/, "плашка решения — тем же «Что делать»");
  assert.match(code, /timerList\(list, \{ compact: true, daemonAlive: alive, redraw \}\)/, "список таймеров — тот же, что на страницах");
  assert.match(code, /openTimerDialog\(\{ agentId: row\.id, onDone: redraw \}\)/, "и то же окно таймера, прямо в карточке");
  assert.doesNotMatch(code, /card\.timers_edit/, "без перехода на страницу агента");
});

test("обзор: проект — карточка-раздел с папкой и счётчиками, его агенты — строки внутри", () => {
  const app = appCode();
  const css = read("web-panel/public/style.css");
  assert.match(app, /h\("section", \{ class: `pgrp\$\{collapsed \? " collapsed" : ""\}`, role: "rowgroup"/, "агенты проекта — внутри его раздела");
  assert.match(app, /h\("span", \{ class: "pj-ic" \}, icon\("folder"\)\)/, "у проекта — значок папки, у агента его нет");
  assert.match(app, /class: "pj-pill pj-att"/, "«требует внимания» — заметной плашкой (не класс .att строки внимания)");
  assert.match(css, /\.pgrp \{[^}]*border-radius: 12px/, "проект — карточка, а не строка таблицы");
  assert.match(css, /\.pgrp \.agent-row \.nm b \{ font-weight: 500; \}/, "имя агента тоньше имени проекта");
  assert.doesNotMatch(app, /class: "chat-mark" \}, "└"\)/, "отметку чата рисует CSS, без второго символа");
});

test("поиск раскрывает свёрнутый проект с найденным агентом, а сам выбор «свёрнуто» не трогает", () => {
  const app = appCode();
  assert.match(app, /function groupCollapsed\(group\) \{ return dash\.collapsed\.has\(group\.id\) && !dash\.q\.trim\(\); \}/);
  const uses = app.match(/dash\.collapsed\.has\(group\.id\)/g) ?? [];
  assert.equal(uses.length, 1, "шапка и строки проекта спрашивают одно и то же: groupCollapsed");
});

test("страница агента: блок «Сейчас» не дёргает страницу — тот же вид и выбор модели не трогает, ниже прежнего не становится", async () => {
  // Файл страницы агента целиком — в отдельном контексте: при загрузке он только объявляет
  // (docs/АРХИТЕКТУРА.md, «Код страницы»), а нужный DOM — подставной.
  const document = { activeElement: null, body: {} };
  const page = { document, LiverUnfinished: {}, ResizeObserver: class { observe() {} disconnect() {} } };
  runInNewContext(read("web-panel/public/app-agent.js"), page, { filename: "app-agent.js" });
  const { replaceLiveBlock } = page;
  const el = (html, height = 0) => {
    const node = { outerHTML: html, offsetHeight: height, style: { minHeight: "" }, replaced: null,
      contains: (x) => x === node.child, child: {}, replaceWith(n) { node.replaced = n; } };
    return node;
  };
  const same = el("<div>a</div>", 120);
  assert.equal(replaceLiveBlock(same, el("<div>a</div>")), false, "тот же вид — без замены");
  const focused = el("<div>a</div>", 120);
  document.activeElement = focused.child;
  assert.equal(replaceLiveBlock(focused, el("<div>b</div>")), false, "человек выбирает модель — без замены");
  document.activeElement = null;
  const old = el("<div>a</div>", 120);
  const next = el("<div>b</div>");
  assert.equal(replaceLiveBlock(old, next), true);
  assert.equal(old.replaced, next);
  assert.equal(next.style.minHeight, "120px", "новый блок не ниже прежнего");
  assert.match(read("web-panel/public/app-state.js"), /if \(live && live\.dataset\.key\) replaceLiveBlock\(live, agentLiveBlock\(live\.dataset\.key\)\);/);
});

test("строка агента: кнопка «что сделать» целиком, колонка действий одна на все сетки, таймер в узком окне — один", () => {
  const css = read("web-panel/public/style.css");
  assert.match(css, /:root \{ --acts-w: 250px; \}/);
  const grids = css.split("\n").filter((l) => /\.row[^{]*\{[^}]*grid-template-columns/.test(l) || /^\s+display: grid; grid-template-columns: minmax\(160px/.test(l));
  for (const line of grids.filter((l) => /190px [^)]/.test(l) && !/sp-wide|fit-content/.test(l))) assert.match(line, /var\(--acts-w\)/, line.trim());
  assert.match(css, /\.fix \{\r?\n\s+flex: none;/, "кнопка не сжимается до «Смен…»");
  assert.match(css, /\.tms \.tm \+ \.tm \{ display: none; \}/);
  assert.match(css, /\.hd > \* \{ white-space: nowrap;/, "заголовок колонки — в одну строку");
});

test("окно до 720 px: свёрнутая строка ящика отдаёт место тому, что ждёт владельца; у кнопки-стрелки есть подпись", () => {
  const css = read("web-panel/public/style.css");
  const term = read("web-panel/public/terminals.js");
  assert.match(css, /\.term-dock\.collapsed \.term-title \.dim, \.term-dock\.collapsed \.term-pre, \.term-dock\.collapsed \.term-toggle-label \{ display: none; \}/);
  assert.match(term, /"aria-label": t\(opened \? "drawer\.collapse" : "drawer\.expand"\)/, "кнопка без слова всё равно названа для чтеца");
  assert.match(css, /\.pj-pills:has\(\.pj-att\) \.pj-pill:first-child \{ display: none; \}/);
});

test("«Кто отвечает»: варианты — вся таблица движков, кроме нынешнего; модель этой машины и DeepSeek — только включённые; галочки — как в мастере", () => {
  const ids = engineTableForPage();
  const on = { localModels: { enabled: true, models: [{ id: "qwen", label: "Qwen" }] }, deepseek: { enabled: true, keySaved: true } };
  const plain = (v) => JSON.parse(JSON.stringify(v)); // массивы из vm — другого мира
  const targets = plain(dash.engineSwitchTargets("codex", on));
  assert.deepEqual(targets.map((x) => x.id), Object.keys(ids).filter((id) => id !== "codex"), "все движки таблицы, кроме нынешнего, в её порядке");
  assert.ok(targets.every((x) => x.available));
  const off = plain(dash.engineSwitchTargets("claude", { localModels: { enabled: true, models: [] }, deepseek: { enabled: true, keySaved: false } }));
  assert.deepEqual(off.filter((x) => !x.available).map((x) => [x.id, x.reason]), [["local", "local_off"], ["deepseek", "deepseek_off"]], "модель не стоит, ключа нет — недоступны с причиной");
  assert.deepEqual(plain(dash.engineSwitchTargets("claude", {})).filter((x) => x.available).map((x) => x.id), ["codex"]);
  assert.equal(dash.engineSwitchProblem({ engine: "" }), "Выберите, кто будет отвечать.");
  assert.equal(dash.engineSwitchProblem({ engine: "claude" }, { localNeedsConsent: true }), "", "у Claude галочек нет");
  assert.match(dash.engineSwitchProblem({ engine: "local" }, { localNeedsConsent: true }), /понимаете риск/);
  // Те же условия, что у мастера: на неподключённый ChatGPT агента не перевести.
  assert.match(dash.engineSwitchProblem({ engine: "codex" }, { accounts: { claude: { connected: true }, codex: { connected: false } } }), /подключите ChatGPT/);
  assert.equal(dash.engineSwitchProblem({ engine: "local" }, { localNeedsConsent: false }), "", "не Windows — без галочки");
  assert.match(dash.engineSwitchProblem({ engine: "deepseek", localRisk: true }, { localNeedsConsent: true }), /Отметьте согласие/);
  assert.equal(dash.engineSwitchProblem({ engine: "deepseek", localRisk: true, cloudConsent: true }, { localNeedsConsent: true }), "");
});

test("карточка: смена агента убирает кнопки чата прежнего, смена ширины перерисовывает «Сейчас»", () => {
  const card = readFileSync(new URL("../web-panel/public/card.js", import.meta.url), "utf8");
  const stop = card.slice(card.indexOf("function stopChat()"), card.indexOf("function pauseChat()"));
  assert.match(stop, /chatActs\.replaceChildren\(\);/);
  assert.match(stop, /chatActs\.hidden = true;/);
  assert.match(card, /addEventListener\("resize", \(\) => \{ if \(sel\.agent\) \{ headSig = ""; overviewSig = ""; paint\(\); \} \}\)/);
});

// После «Включить новую версию»: страница ждёт НОВЫЙ сервер и не молчит, если его нет.
function fakeClock() {
  let now = 0;
  return { now: () => now, sleep: async (ms) => { now += ms; } };
}
test("перезапуск: новый сервер — другая метка boot; прежний и молчание не считаются", async () => {
  const clock = fakeClock();
  const answers = [{ boot: "old" }, null, null, { boot: "new" }];
  const seen = [];
  const result = await dash.waitForRestart({ oldBoot: "old", probe: async () => { const a = answers.shift(); seen.push(a); return a; }, ...clock });
  assert.equal(result, "back");
  assert.equal(seen.length, 4, "ждёт, пока не ответит новый");
});
test("перезапуск: у прежней версии сервера метки нет — подойдёт любой ответ с меткой; ошибка сети — не ответ", async () => {
  const clock = fakeClock();
  const answers = [{ ok: true }, "throw", { boot: "x1" }];
  const probe = async () => { const a = answers.shift(); if (a === "throw") throw new Error("fetch failed"); return a; };
  assert.equal(await dash.waitForRestart({ oldBoot: null, probe, ...clock }), "back");
});
test("перезапуск: новый сервер не ответил за 45 с — timeout (страница показывает ошибку)", async () => {
  const clock = fakeClock();
  let calls = 0;
  const result = await dash.waitForRestart({ oldBoot: "old", probe: async () => { calls++; return null; }, ...clock });
  assert.equal(result, "timeout");
  assert.equal(dash.RESTART_WAIT_MS, 45000);
  assert.equal(calls, 45, "раз в секунду");
});
test("страница: после POST /api/restart и обновления ждёт новый сервер, без него — ясная ошибка", () => {
  const app = read("web-panel/public/app-lifecycle.js");
  assert.match(app, /await api\("POST", "\/api\/restart"\);\s*toast\(t\("dash\.outdated_restarting"\)\);\s*watchRestart\(/);
  assert.match(app, /watchRestart\(oldBoot\?\.boot \?\? null, ver\(result\.to\)\)/, "и после обновления");
  assert.match(app, /if \(IN_LIVER_APP\) location\.assign\("\/liver-restarted"\); else location\.reload\(\);/, "новый сервер — вход заново, в программе — без защиты от частых входов");
  assert.match(app, /t\(IN_LIVER_APP \? "dash\.restart_failed" : "dash\.restart_failed_browser"/);
});
test("консоль в окне: размер — не ниже 40 строк, редко и только на виду; низкий ящик держит строку курсора", async () => {
  const { CONSOLE_MIN_ROWS } = await import("../console-core/holder-protocol.mjs");
  assert.equal(dash.CONSOLE_MIN_ROWS, CONSOLE_MIN_ROWS, "окно и держатель — одно число");
  const plain = (v) => JSON.parse(JSON.stringify(v));
  // «Пониже» даёт ~10 строк — консоль всё равно 40: в низкой копии перерисовок копятся в прокрутке.
  assert.deepEqual(plain(dash.consoleSizeRequest({ proposed: { cols: 132, rows: 10 } })), { cols: 132, rows: 40 });
  assert.deepEqual(plain(dash.consoleSizeRequest({ proposed: { cols: 132, rows: 61 } })), { cols: 132, rows: 61 }, "«Весь экран» — по ящику");
  assert.equal(dash.consoleSizeRequest({ proposed: { cols: 132, rows: 20 }, last: "132x40" }), null, "«Половина» после «Пониже» — тот же размер, не просим");
  assert.equal(dash.consoleSizeRequest({ proposed: { cols: 132, rows: 10 }, visible: false }), null, "свёрнут или вкладка «Что происходит»");
  assert.equal(dash.consoleSizeRequest({ proposed: { cols: 132, rows: 10 }, pageHidden: true }), null, "страница скрыта");
  assert.equal(dash.consoleSizeRequest({ proposed: { cols: 132, rows: 10 }, dragging: true }), null, "ручку ещё тянут");
  assert.equal(dash.consoleSizeRequest({ proposed: undefined }), null, "нет замера (ящик без размеров)");
  assert.equal(dash.consoleSizeRequest({ proposed: { cols: 2, rows: 1 } }), null, "ящик сжат до нуля");
  assert.deepEqual(plain(dash.consoleSizeRequest({ proposed: { cols: 900, rows: 500 } })), { cols: 500, rows: 200 });
  // Экран 40 строк по 15 px в ящике 150 px: курсор на строке 39 — видны строки 30–39.
  assert.equal(dash.consoleScrollTop({ cursorRow: 39, rows: 40, rowHeight: 15, viewHeight: 150 }), 450);
  assert.equal(dash.consoleScrollTop({ cursorRow: 12, rows: 40, rowHeight: 15, viewHeight: 150 }), 45, "сессия только началась: поле ввода посреди экрана");
  assert.equal(dash.consoleScrollTop({ cursorRow: 3, rows: 40, rowHeight: 15, viewHeight: 150 }), 0);
  assert.equal(dash.consoleScrollTop({ cursorRow: 39, rows: 40, rowHeight: 15, viewHeight: 900 }), 0, "ящик выше экрана — прокрутки нет");

  const term = read("web-panel/public/terminals.js");
  assert.doesNotMatch(term, /fit\.fit\(\)/, "экран в окне не подгоняется под ящик сам: он размера консоли");
  assert.match(term, /if \(message\.type === "snapshot"\) \{[^}]*?\{ resync\(controller, id\); return; \}\s*feed\.shown = true;\s*term\.reset\(\);\s*useWidths\(message\.unicode\);\s*fitToConsole\(message\);\s*term\.write\(data,/, "снимок — в экран его размера и с шириной знаков его консоли, до записи");
  assert.match(term, /allowProposedApi: true/, "term.unicode — предлагаемый API xterm.js");
  assert.match(term, /message\.type === "size"\) \{\s*fitToConsole\(message\);/, "размер, заданный другим окном");
  assert.match(term, /consoleSizeRequest\(\{ proposed, last: lastSize, visible: isOpen\(\) && !body\.hidden, pageHidden: !window\.LiverPolls\.visible\(\), dragging \}\)/);
  assert.match(term, /dragging = true;/);
  assert.match(term, /addEventListener\("lostpointercapture", up, \{ once: true \}\)/, "отпустили или отмена — размер один раз");
  assert.match(term, /term\.open\(scroller\)/);
  const css = read("web-panel/public/style.css");
  assert.match(css, /\.term-scroll \{[^}]*box-sizing: content-box;[^}]*overflow: auto;[^}]*scrollbar-gutter: stable;/, "замер FitAddon — без отступов и полосы");
  assert.match(css, /\.term-scroll \.xterm \{ overflow: hidden; width: max-content; min-width: 100%; \}/, "невидимое поле ввода xterm не удлиняет прокрутку, широкий экран — прокрутка вбок, не обрезка");
  // Два окна разной ширины не перетягивают размер: окно не просит снова то, что уже просило,
  // а отложенная просьба не сбрасывается частыми снимками tmux.
  assert.match(term, /if \(key === asked\) return;\s*asked = key;/);
  assert.match(term, /function sendSize\(\) \{\s*pinSoon\(\);\s*if \(sizeTimer\) return;/);
  assert.doesNotMatch(term, /clearTimeout\(sizeTimer\)/);
  assert.match(term, /viewHeight: scroller\.clientHeight - padTop/, "отступ слоя учтён: строка курсора у самого края");
  assert.match(css, /html \{[^}]*scrollbar-gutter: stable;/, "полоса прокрутки страницы не сужает консоль, когда ящик выше");
});

// Раскрытое «Подробнее» карточки переживает перерисовку; у мастера подписка —
// «подключено · подписка Max», а не «· подписка max»; агент модели этой машины без модели — имя движка.
test("«Подробнее» карточки не схлопывается при перерисовке; подписка в мастере — полной строкой", () => {
  const app = appCode();
  assert.match(app, /open: Boolean\(key\) && openTech\.has\(key\)/);
  assert.match(read("web-panel/public/card.js"), /techDetails\(\[[^\n]*`card:\$\{agent\.id\}`\)/);
  assert.match(app, /t\("account\.connected_plan", \{ plan: planName\(acc\.plan\) \}\)/);
  assert.match(app, /return label \? `\$\{label\} · \$\{t\(/);
  for (const lang of ["ru", "en"]) {
    const dict = JSON.parse(read(`locales/${lang}/web.json`));
    assert.doesNotMatch(dict["account.connected_plan"], /^·/, `${lang}: строка мастера начинается с «·»`);
    assert.match(dict["account.header_plan"], /\{plan\}/);
  }
});

// --- Таймеры: время словами, метки, действия, последний запуск, окно ------------------------

test("время словами: сегодня, завтра, вчера, день недели, дата; в en — свои слова", () => {
  const now = new Date(2026, 9, 28, 14, 0); // среда
  const at = (d, h, m) => new Date(2026, 9, d, h, m).toISOString();
  assert.equal(dash.relWhen(at(28, 9, 5), now), "сегодня в 9:05");
  assert.equal(dash.relWhen(at(29, 9, 0), now), "завтра в 9:00");
  assert.equal(dash.relWhen(at(27, 23, 31), now), "вчера в 23:31");
  assert.equal(dash.relWhen(at(30, 18, 0), now), "в пятницу в 18:00", "до недели вперёд — днём недели");
  assert.equal(dash.relWhen(at(31, 18, 0), now), "в субботу в 18:00");
  assert.match(dash.relWhen(at(10, 8, 0), now), /^10 окт\.? в 8:00$/, "дальше — датой");
  assert.match(dash.relWhen(new Date(2027, 0, 3, 8, 0).toISOString(), now), /2027/, "другой год — с годом");
  assert.equal(dash.relWhen("не дата", now), "—");
  assert.match(dash.exactWhen(at(28, 9, 5)), /2026/, "подсказка — точный момент");
  try {
    dash.setTranslator(translator("en"));
    assert.equal(dash.relWhen(at(29, 9, 0), now), "tomorrow at 9:00\u00a0AM");
    assert.equal(dash.relWhen(at(30, 18, 0), now), "Friday at 6:00\u00a0PM");
  } finally { dash.setTranslator(translator("ru")); }
});

test("таймер: метка и действия по состоянию — закончившийся не «запускают», выключенного агента открывают", () => {
  const plain = (x) => JSON.parse(JSON.stringify(x));
  const cases = [
    [{ state: "ended" }, "ended", "ended", { primary: "extend", menu: ["delete"] }],
    [{ state: "paused" }, "paused", "paused", { primary: "resume", menu: ["fire_once", "edit", "delete"] }],
    [{ state: "agent_gone" }, "agent_gone", "failed", { primary: "delete", menu: [] }],
    [{ state: "agent_off" }, "agent_off", "active", { primary: "open_agent", menu: ["edit", "delete"] }],
    [{ state: "on", lastRun: { status: "failed", detailKey: "timer.detail.bad_schedule" } }, "failed", "failed", { primary: "fix_schedule", menu: ["pause", "edit", "delete"] }],
    [{ state: "on", lastRun: { status: "failed" } }, "failed", "failed", { primary: "fire", menu: ["pause", "edit", "delete"] }],
    [{ state: "on", lastRun: { status: "queued" } }, "queued", "active", { primary: "fire", menu: ["pause", "edit", "delete"] }],
    [{ state: "on", lastRun: { status: "delivered" } }, "on", "active", { primary: "fire", menu: ["pause", "edit", "delete"] }],
    // Закончился, а потом его «запустили»: последний итог delivered, но таймер всё равно закончился.
    [{ state: "ended", lastResult: { status: "delivered" }, lastRun: { status: "delivered" } }, "ended", "ended", { primary: "extend", menu: ["delete"] }],
  ];
  for (const [tm, badge, group, actions] of cases) {
    assert.equal(dash.timerBadge(tm), badge, JSON.stringify(tm));
    assert.equal(dash.timerGroup(tm), group, JSON.stringify(tm));
    assert.deepEqual(plain(dash.timerActions(tm)), actions, JSON.stringify(tm));
  }
  for (const lang of ["ru", "en"]) {
    const tr = translator(lang);
    for (const [tm] of cases) {
      assert.ok(tr.has(`timer.badge.${dash.timerBadge(tm)}`), `${lang}: метка ${dash.timerBadge(tm)}`);
      for (const id of [dash.timerActions(tm).primary, ...dash.timerActions(tm).menu]) assert.ok(tr.has(["edit", "delete"].includes(id) ? `common.${id}` : `timer.${id}`), `${lang}: действие ${id}`);
    }
  }
  const list = [
    { title: "б", state: "ended" }, { title: "в", state: "paused" }, { title: "г", state: "on", nextFireAt: "2026-10-28T18:00:00Z" },
    { title: "д", state: "on", nextFireAt: "2026-10-28T09:00:00Z" }, { title: "е", state: "agent_gone" },
  ];
  assert.deepEqual([...dash.sortTimers(list)].map((x) => x.title), ["д", "г", "е", "в", "б"], "действующие по сроку, ошибка, пауза, закончившиеся");
  assert.deepEqual({ ...dash.timerCounts(list) }, { all: 5, active: 2, paused: 1, ended: 1, failed: 1 });
});

test("последний запуск — одной строкой: значок, когда и причина; «закончился» запуском не считается", () => {
  const now = new Date(2026, 9, 28, 14, 0);
  const at = (d, h, m) => new Date(2026, 9, d, h, m).toISOString();
  const line = (r) => ({ ...dash.lastRunLine(r, now) });
  assert.deepEqual(line(null), { cls: "none", text: "ещё не запускался" });
  assert.deepEqual(line({ status: "finished", at: at(28, 9, 0) }), { cls: "none", text: "ещё не запускался" });
  assert.deepEqual(line({ status: "delivered", at: at(27, 23, 31) }), { cls: "ok", text: "✓ вчера в 23:31 — передано агенту" });
  assert.deepEqual(line({ status: "queued", at: at(28, 13, 50), detail: "агент спит — панель будит его" }), { cls: "wait", text: "⏳ ждёт агента с 13:50: агент спит — панель будит его" });
  assert.deepEqual(line({ status: "skipped", at: at(28, 9, 0), detail: "агент был выключен" }), { cls: "warn", text: "⚠ сегодня в 9:00 — пропущен: агент был выключен" });
  assert.deepEqual(line({ status: "failed", at: at(28, 9, 0) }), { cls: "bad", text: "✕ сегодня в 9:00 — не сработал" });
});

test("окно таймера: поля ↔ расписание туда и обратно; ошибки — ключами словаря", () => {
  const form = (timer) => ({ ...dash.timerFormOf(timer, { localZone: "Europe/Moscow" }) });
  const body = (f) => ({ ...dash.timerBodyOf({ ...form(null), ...f }) });
  const fresh = form(null);
  assert.equal(fresh.kind, "daily");
  assert.equal(fresh.whenOffline, "skip", "по умолчанию — пропустить, если агент выключен");
  const round = [
    [{ kind: "daily", time: "09:00" }, { cron: "0 9 * * *" }],
    [{ kind: "weekly", time: "08:30", days: [5, 1, 3] }, { cron: "30 8 * * 1,3,5" }],
    [{ kind: "monthly", time: "10:15", day: 5 }, { cron: "15 10 5 * *" }],
    [{ kind: "every", n: 90, unit: "minutes" }, { every: "90m" }],
    [{ kind: "every", n: 2, unit: "hours", first: "07:00" }, { every: "2h", first: "07:00" }],
    [{ kind: "cron", cron: "*/15 9-18 * * 1-5", tz: "UTC" }, { cron: "*/15 9-18 * * 1-5", tz: "UTC" }],
  ];
  for (const [fields, schedule] of round) {
    const b = body(fields);
    assert.equal(b.error, undefined, JSON.stringify(fields));
    for (const [k, v] of Object.entries(schedule)) assert.equal(b[k], v, `${JSON.stringify(fields)}: ${k}`);
    assert.equal(b.until, null);
    assert.equal(b.whenOffline, "skip");
  }
  // Сохранённое расписание открывается теми же полями.
  assert.deepEqual([form({ schedule: { kind: "cron", expression: "30 8 * * 1-5", timeZone: "Europe/Moscow" } })].map((f) => [f.kind, f.time, f.days.join(","), f.advanced]), [["weekly", "08:30", "1,2,3,4,5", false]]);
  assert.equal(form({ schedule: { kind: "cron", expression: "0 9 5 * *" } }).kind, "monthly");
  assert.equal(form({ schedule: { kind: "cron", expression: "0 9 * * *", timeZone: "UTC" } }).advanced, true, "чужой пояс — «Дополнительно» раскрыто");
  assert.equal(form({ schedule: { kind: "cron", expression: "*/15 9-18 * * 1-5" } }).kind, "cron", "сложное — своим выражением");
  const iv = form({ schedule: { kind: "interval", everyMinutes: 120, anchor: new Date(2026, 9, 28, 7, 0).toISOString() }, whenOffline: "start" });
  assert.deepEqual([iv.kind, iv.n, iv.unit, iv.first, iv.whenOffline], ["every", 2, "hours", "07:00", "start"]);
  const until = form({ schedule: { kind: "cron", expression: "0 9 * * *" }, until: new Date(2026, 11, 31, 23, 59).toISOString() });
  assert.deepEqual([until.keep, until.untilDate, until.untilTime], ["until", "2026-12-31", "23:59"]);
  assert.equal(body({ keep: "until", untilDate: "2026-12-31", untilTime: "23:59" }).until, new Date(2026, 11, 31, 23, 59).toISOString());
  // Ошибки — ключами словаря, они есть на обоих языках.
  const errors = [body({ kind: "weekly", days: [] }), body({ kind: "monthly", day: 31 }), body({ kind: "every", n: 0 }), body({ kind: "daily", time: "" }), body({ kind: "cron", cron: " " }), body({ keep: "until", untilDate: "" })].map((b) => b.error);
  assert.deepEqual(errors, ["timer.f.no_days", "timer.f.bad_day", "timer.f.bad_every", "timer.f.bad_time", "timer.f.no_cron", "timer.f.no_until"]);
  for (const lang of ["ru", "en"]) for (const key of errors) assert.ok(translator(lang).has(key), `${lang}: ${key}`);
});

test("«Новый таймер» без агентов: кнопка выключена с подсказкой, окно не шлёт запрос без агента", () => {
  const timers = read("web-panel/public/timers.js");
  const source = /^function newTimerButton[\s\S]*?^}/m.exec(timers)?.[0];
  assert.ok(source, "newTimerButton в timers.js");
  const h = (tag, attrs, ...children) => ({ tag, attrs, children: children.flat() });
  const make = (agents) => runInNewContext(`${source}; newTimerButton(() => {})`, { h, icon: () => null, t: (k) => k, state: { agents } });
  const off = make([]);
  const button = off.tag === "button" ? off : off.children.find((c) => c?.tag === "button");
  assert.equal(button.attrs.disabled, true);
  assert.ok(JSON.stringify(off).includes("timer.need_agent"), "рядом — «сначала создайте агента»");
  const on = make([{ id: "a" }]);
  assert.deepEqual([on.tag, on.attrs.disabled], ["button", false]);
  for (const lang of ["ru", "en"]) for (const key of ["timer.need_agent", "timer.f.no_agent"]) assert.ok(translator(lang).has(key), `${lang}: ${key}`);
  // Проверка агента — до запроса: пустой выбор ушёл бы на /api/agents//timers.
  const submit = /onsubmit: async[\s\S]*?api\("POST", `\/api\/agents\//.exec(timers)?.[0] ?? "";
  assert.match(submit, /!state\.agents\.some\(\(a\) => a\.id === agentSelect\.value\)[\s\S]*?return;/);
});

test("карточка: «Следующий таймер» — первый не на паузе; все на паузе — «на паузе», а не прежний срок", () => {
  const now = new Date(2026, 11, 28, 12, 0);
  const tm = (id, enabled, at) => ({ id, agent: "a", title: id, enabled, state: enabled ? "on" : "paused", nextFireAt: new Date(at).toISOString() });
  // Таймер на паузе со сроком раньше всех — не «следующий».
  const mixed = dash.nextTimerOf(dash.timerChips([tm("p", false, new Date(2026, 11, 28, 9, 0)), tm("on", true, new Date(2026, 11, 28, 18, 0))], "a", now));
  assert.deepEqual([mixed.kind, mixed.chip.id, mixed.more], ["next", "on", 1]);
  const paused = dash.nextTimerOf(dash.timerChips([tm("p1", false, new Date(2026, 11, 28, 9, 0)), tm("p2", false, new Date(2026, 11, 29, 9, 0))], "a", now));
  assert.deepEqual([paused.kind, paused.more], ["paused", 2]);
  assert.equal(dash.nextTimerOf([]).kind, "none");
  for (const lang of ["ru", "en"]) assert.ok(translator(lang).has("card.next_timer_paused"), lang);
  const card = read("web-panel/public/card.js");
  assert.match(card, /nextTimerOf\(timerChips\(/, "карточка берёт следующий таймер из nextTimerOf");
  assert.match(card, /card\.next_timer_paused/);
});

test("окно таймера: правка интервала, «Начать с» не тронуто — сетка прежняя, запуск не уезжает на сутки", () => {
  // Таймер заведён вчера в 1:26 «каждый час» (начало отсчёта — момент создания). Сегодня в 1:31
  // владелец ставит «каждые 30 минут». «Начать с» показывает 01:26, но уходить должно точное
  // начало отсчёта: «01:26» значило бы «ближайшие 1:26», то есть завтра.
  const anchor = new Date(2026, 11, 27, 1, 26).toISOString();
  const now = new Date(2026, 11, 28, 1, 31);
  const timer = { schedule: { kind: "interval", everyMinutes: 60, anchor }, whenOffline: "skip" };
  const form = dash.timerFormOf(timer, { localZone: "Europe/Moscow" });
  assert.equal(form.first, "01:26", "«Начать с» показывает время начала отсчёта");
  const before = dash.timerBodyOf(form, { now });
  const after = dash.timerBodyOf({ ...form, n: 30, unit: "minutes" }, { now });
  assert.notEqual(JSON.stringify(after), JSON.stringify(before), "шаг изменился — расписание уходит на сервер");
  assert.equal(after.first, anchor, "уходит начало отсчёта целиком, а не «ЧЧ:ММ»");
  const next = computeNext(validateSchedule(scheduleFromInput(after, now)), now).getTime();
  assert.ok(next > now.getTime() && next - now.getTime() <= 30 * 60_000, `следующий запуск ${new Date(next).toISOString()}`);
  // Владелец сам сменил «Начать с» — уходит его «ЧЧ:ММ», как раньше.
  assert.equal(dash.timerBodyOf({ ...form, n: 30, unit: "minutes", first: "07:00" }, { now }).first, "07:00");
  assert.equal(dash.timerBodyOf({ ...form, n: 30, unit: "minutes", first: "" }, { now }).first, undefined, "пусто — отсчёт от сохранения");
});

test("окно таймера: «каждые 1 и 7 дней» — cron в поясе, время не уходит после перевода часов; прочие N дней — интервал", () => {
  const ny = "America/New_York";
  const now = new Date(2026, 2, 6, 12, 0);
  const fresh = (f) => dash.timerBodyOf({ ...dash.timerFormOf(null, { localZone: ny }), kind: "every", unit: "days", ...f }, { now });
  const daily = fresh({ n: 1, first: "09:00" });
  assert.deepEqual([daily.cron, daily.tz, daily.every], ["0 9 * * *", ny, undefined]);
  const weekly = fresh({ n: 7, first: "09:00" });
  assert.equal(weekly.cron, `0 9 * * ${new Date(2026, 2, 7, 9, 0).getDay()}`, "день недели — первого запуска (завтра в 9:00)");
  assert.deepEqual([fresh({ n: 2, first: "09:00" }).every, fresh({ n: 2, first: "09:00" }).cron], ["2d", undefined], "*/2 в поле дня — 31-го и 1-го подряд: остаётся интервалом");
  const blank = fresh({ n: 1, first: "" });
  assert.equal(blank.cron, `${now.getMinutes()} ${now.getHours()} * * *`, "пусто — с времени сохранения");
  // Нью-Йорк переходит на летнее время 8.03.2026: cron держит 9:00, интервал в сутки уходит на 10:00.
  let at = new Date("2026-03-06T15:00:00Z");
  const cronHours = [];
  for (let i = 0; i < 4; i++) { at = nextRun(daily.cron, ny, at); cronHours.push(zonedParts(at, ny).hour); }
  assert.deepEqual(cronHours, [9, 9, 9, 9]);
  const interval = { kind: "interval", everyMinutes: 1440, anchor: "2026-03-07T14:00:00.000Z" };
  assert.equal(zonedParts(computeNext(interval, new Date("2026-03-09T00:00:00Z")), ny).hour, 10, "прежний путь — интервал — после перевода в 10:00");
  // Сохранённый интервал «каждый день» открывается полями «каждые 1 дней» и с нетронутым «Начать с»
  // уходит cron того же времени, что у начала отсчёта.
  const stored = dash.timerFormOf({ schedule: { kind: "interval", everyMinutes: 1440, anchor: new Date(2026, 2, 1, 8, 15).toISOString() } }, { localZone: ny });
  assert.deepEqual([stored.kind, stored.n, stored.unit], ["every", 1, "days"]);
  assert.equal(dash.timerBodyOf(stored, { now }).cron, "15 8 * * *");
});

test("расписание на сутки вперёд: завтрашние часы помечены, перед первым — разделитель «Завтра»", () => {
  const now = new Date(2026, 9, 28, 22, 10);
  const runs = [
    { at: new Date(2026, 9, 28, 23, 0).toISOString(), status: "upcoming", title: "a" },
    { at: new Date(2026, 9, 29, 0, 30).toISOString(), status: "upcoming", title: "b" },
    { at: new Date(2026, 9, 29, 9, 0).toISOString(), status: "upcoming", title: "c" },
  ];
  const blocks = dash.scheduleByHour(runs, now);
  assert.deepEqual([...blocks].map((b) => `${b.label}${b.later ? " later" : ""}${b.newDay ? " new" : ""}`), ["23:00", "00:00 later new", "09:00 later"]);
});

test("страница «Таймеры»: одно окно таймера со всех трёх мест, тексты пользователя — только текстом", () => {
  const timers = read("web-panel/public/timers.js").replace(/\/\/.*$/gm, "");
  const app = appCode().replace(/\/\/.*$/gm, "");
  // Создают и меняют таймер только через openTimerDialog: на странице «Таймеры», агента, в «Расписании» и в карточке.
  assert.match(timers, /function viewTimers\(\)[\s\S]*?openTimerDialog\(/);
  assert.match(timers, /function timersCard\(agent\)[\s\S]*?openTimerDialog\(\{ agentId: agent\.id/);
  assert.match(timers, /function viewSchedule\(\)[\s\S]*?openTimerById\(run\.timerId\)/);
  assert.doesNotMatch(app, /function (timerForm|timerRows|viewTimers|viewSchedule)\b/, "прежние формы удалены");
  // Название и задание пишут люди и агенты: на страницу — только через h() (текстовые узлы), без innerHTML.
  assert.doesNotMatch(timers, /innerHTML|insertAdjacentHTML|outerHTML/);
  // Окно спрашивает код защиты, когда таймер даёт агенту работу, — как прежде.
  assert.match(timers, /guard\.instruct_code_prompt/);
  // Подробности (номер, сырое расписание, пояс) — под «Подробнее», не в строке.
  assert.match(timers, /class: "tmr-more", role: "region", hidden: true/);
});

test("страница: имена верхнего уровня в разных файлах не совпадают — поздний файл молча подменил бы функцию раннего", () => {
  // Классические скрипты делят одно глобальное пространство: function copyButton в timers.js
  // заменила бы copyButton из app.js во всей странице.
  // Файлы — из index.html: новый скрипт страницы проверяется сам.
  const files = pageScripts();
  assert.ok(files.includes("app.js") && files.includes("dash.js"), "разбор index.html не сломан");
  const owner = new Map();
  for (const file of files) {
    for (const m of read(`web-panel/public/${file}`).matchAll(/^(?:async\s+)?function\s+([A-Za-z_$][\w$]*)|^(?:const|let|var|class)\s+([A-Za-z_$][\w$]*)/gm)) {
      const name = m[1] ?? m[2];
      assert.ok(!owner.has(name) || owner.get(name) === file, `${name}: и в ${owner.get(name)}, и в ${file}`);
      owner.set(name, file);
    }
  }
});

/**
 * Места, где страница вставила бы разметку строкой: запись innerHTML/outerHTML,
 * insertAdjacentHTML, document.write, createContextualFragment. Чтение outerHTML для
 * сравнения — можно. Комментарии не считаются.
 */
function htmlSinks(src) {
  const code = src.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, "")).split(/\r?\n/).map((l) => (/^\s*\/\//.test(l) ? "" : l.replace(/\s\/\/\s.*$/, "")));
  const out = [];
  code.forEach((line, i) => {
    if (/\.innerHTML\b|\.outerHTML\s*(\+?=)(?!=)|\binsertAdjacentHTML\b|\bdocument\.write(ln)?\s*\(|\bcreateContextualFragment\b/.test(line)) out.push(`${i + 1}: ${line.trim()}`);
  });
  return out;
}

test("страница: разметка — только через h(), ни одного innerHTML и родственников ни в одном своём скрипте", () => {
  for (const file of pageScripts()) assert.deepEqual(htmlSinks(read(`web-panel/public/${file}`)), [], file);
  // Негатив-контроль: каждая форма ловится, сравнение outerHTML и комментарий — нет.
  for (const bad of ["el.innerHTML = x;", "el.innerHTML += x;", "el.outerHTML = x;", "el.insertAdjacentHTML('beforeend', x);", "document.write(x);", "range.createContextualFragment(x);"]) {
    assert.equal(htmlSinks(bad).length, 1, bad);
  }
  assert.deepEqual(htmlSinks("if (old.outerHTML === next.outerHTML) return false;\n// el.innerHTML = x"), []);
});

test("страница: родной append, prepend и replaceChildren — только с детьми, которые не бывают пустыми; остальное — addChildren и setChildren", () => {
  for (const file of pageScripts()) assert.deepEqual(nativeEmptyChildren(read(`web-panel/public/${file}`)), [], `${file}: пустой ребёнок напечатался бы словом null`);
  // Негатив-контроль: каждая форма, где ребёнок бывает пустым, ловится; очевидные дети — нет.
  for (const bad of ["el.append(null);", "el.append(a ? h('p') : null);", "el.append(h('p'), x && h('p'));", "el.append(...list);", "el.replaceChildren(make());", "el.prepend(undefined);",
    "const fix = on ? h('p') : null;\ncard.append(h('h2'),\n  fix);", "let b = h('p');\nb = null;\nel.append(b);", "function f(note) { el.append(note); }", "el.append(...rows.map((x) => x.ok && h('p')));"]) {
    assert.equal(nativeEmptyChildren(bad).length, 1, bad);
  }
  for (const good of ["el.append(h('p', {}, a ? b : null), icon('x'), 'text');", "el.replaceChildren();", "const d = h('p', {});\ndocument.body.append(d);", "el.append(...rows.map((x) => h('li', {}, x)));", "addChildren(el, null);"]) {
    assert.deepEqual(nativeEmptyChildren(good), [], good);
  }
});

test("страница: addChildren, setChildren и h пропускают пустое и раскрывают вложенные списки", () => {
  const made = () => ({ kids: [], append(...c) { this.kids.push(...c); }, replaceChildren(...c) { this.kids = c; }, setAttribute() {}, addEventListener() {} });
  const sandbox = { document: { getElementById: () => null, createElement: made } };
  runInNewContext(`${read("web-panel/public/app-dom.js")}\nglobalThis.out = { h, addChildren, setChildren };`, sandbox);
  const { h, addChildren, setChildren } = sandbox.out;
  const el = made();
  addChildren(el, "a", null, undefined, false, [0, [null, "b"]]);
  assert.deepEqual([...el.kids], ["a", 0, "b"]);
  setChildren(el, null, "c");
  assert.deepEqual([...el.kids], ["c"]);
  assert.deepEqual([...h("p", {}, null, ["d", false]).kids], ["d"]);
});

// «Посчитано N мин назад» на странице «Место» тикает на месте: часы страницы обновляют подпись
// без запроса к серверу, пока она на странице и вкладка открыта.
test("«Посчитано N мин назад»: подпись тикает сама, без запроса; ушла со страницы — забыта", () => {
  const start = Date.parse("2026-12-28T10:00:00Z");
  const computedAt = new Date(start).toISOString();
  const ru = translator("ru");
  const counted = (min) => ru("disk.counted", { ago: ru("time.minutes_ago", { count: min }) });
  assert.equal(dash.countedText(computedAt, start + 5_000), ru("disk.counted_now"));
  assert.equal(dash.countedText(computedAt, start + 5 * 60_000), counted(5));
  assert.equal(dash.countedText("не дата", start), "");
  assert.equal(dash.agoText(computedAt, start + 3 * 3600_000), ru("time.hours_ago", { count: 3 }));

  let clock = start;
  const timers = new Map();
  let nextId = 1;
  // Опрос страницы (polls.js) — подставной: срок и снятие видно тесту.
  const every = (ms, fn) => { const id = nextId++; timers.set(id, { fn, ms }); return { stop: () => timers.delete(id) }; };
  const live = dash.createLiveClock({ every, everyMs: 30_000, now: () => clock });
  // Узел страницы — тем же путём, что liveText в app.js: есть на странице или нет.
  const node = { isConnected: true, textContent: "" };
  live.add((at) => { if (!node.isConnected) return false; node.textContent = dash.countedText(computedAt, at); return true; });
  assert.equal(node.textContent, ru("disk.counted_now"), "текст — сразу");
  assert.deepEqual([...timers.values()].map((x) => x.ms), [30_000], "один опрос, раз в 30 с — не реже раза в минуту");
  const fire = () => [...timers.values()].forEach((x) => x.fn());
  clock += 61_000; fire();
  assert.equal(node.textContent, counted(1), "минута прошла — подпись сменилась без перерисовки");
  live.add((at) => { node.textContent = dash.countedText(computedAt, at); return node.isConnected; });
  assert.equal(timers.size, 1, "вторая подпись — тот же опрос");
  node.isConnected = false;
  clock += 60_000; fire();
  assert.equal(live.size, 0, "узел ушёл со страницы — забыт");
  assert.equal(timers.size, 0, "подписей нет — опрос снят");
  assert.equal(live.running, false);

  const app = appCode();
  assert.match(app, /liveText\(h\("span", \{ class: "muted", "data-live": "disk-counted"[^\n]{0,200}?\(at\) => AgentDash\.countedText\(data\.computedAt, at\)\)/, "страница «Место» рисует подпись часами, а не строкой на момент отрисовки");
  assert.match(app, /const liveClock = AgentDash\.createLiveClock\(\{ every: LiverPolls\.every \}\);/, "часы подписей — опрос страницы: в скрытом окне не тикают (tests/test-web-polls.mjs)");
});

// xterm.js копит вывод в своей очереди; скрытая вкладка разбирает его редко, и очередь росла
// бы без предела (выше 50 МБ xterm.js отказывает в записи). Окно считает неразобранное.
test("консоль в окне: неразобранный вывод сверх снимка — не больше CONSOLE_BACKLOG_LIMIT, потом свежий снимок; успевающее окно пишет всё", () => {
  const limit = dash.CONSOLE_BACKLOG_LIMIT;
  assert.ok(limit >= 1024 * 1024 && limit < 50 * 1024 * 1024, "ниже порога, где xterm.js отказывает в записи");
  const fast = dash.consoleBacklog(100);
  assert.equal(fast.snapshot(90), true, "снимок почти с предел — законно");
  for (let i = 0; i < 1000; i++) { assert.equal(fast.add(60), true, "вывод сразу после большого снимка не отставание"); fast.done(60); }
  fast.done(90);
  assert.equal(fast.over, false);
  const slow = dash.consoleBacklog(100);
  assert.equal(slow.snapshot(10), true);
  assert.equal(slow.add(60), true);
  assert.equal(slow.add(60), false, "сверх предела и снимка — не писать");
  assert.equal(slow.pending, 70, "не записанное не в счёт");
  slow.done(70);
  assert.equal(slow.add(1), false, "отставшее окно ждёт свежего снимка, а не пишет дальше с дырой");
  // Кадры tmux: новый кадр, пока прежние не разобраны сверх предела, — тоже отставание.
  const frames = dash.consoleBacklog(100);
  for (let i = 0; i < 3; i++) assert.equal(frames.snapshot(40), true);
  assert.equal(frames.snapshot(40), false);
  const page = read("web-panel/public/terminals.js");
  assert.match(page, /if \(!backlog\.add\(bytes\.length\)\) \{ resync\(controller, id\); return; \}\s*term\.write\(bytes, \(\) => backlog\.done\(bytes\.length\)\);/, "окно считает каждый вывод и снимает счёт по разбору");
  assert.match(page, /if \(!backlog\.snapshot\(data\.length\)\) \{ resync\(controller, id\); return; \}[\s\S]{0,300}?term\.write\(data, \(\) => backlog\.done\(data\.length\)\);/, "и каждый снимок (кадры tmux)");
  assert.match(page, /term\.write\("", \(\) => \{ if \(stream === controller\) openStream\(id, \{ keepInput: true \}\); \}\);/, "свежий снимок — после разбора отданного, напечатанное не теряется");
  assert.match(page, /if \(stream === controller && feed\.shown && !feed\.ended\) \{ resync\(controller, id\); return; \}/, "поток, закрытый отставшему окну, открывается заново сразу");
});
