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
import { translator } from "../console-core/i18n.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => readFileSync(join(root, rel), "utf8").replace(/^﻿/, "");

function loadDash() {
  const sandbox = {};
  sandbox.globalThis = sandbox;
  sandbox.Intl = Intl;
  runInNewContext(read("web-panel/public/dash.js"), sandbox, { filename: "dash.js" });
  // Подписи — из русского словаря (locales/ru): тем же переводчиком, что у страницы.
  sandbox.AgentDash.setTranslator(translator("ru"));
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
  assert.deepEqual(scripts, ["xterm.js", "xterm-addon-fit.js", "i18n.js", "dash.js", "welcome.js", "app.js", "chatview.js", "terminals.js"],
    "терминал и словарь, вычисления — до кода страницы; консоли — после app.js, на чьих api/h/t они стоят");
  const app = read("web-panel/public/app.js");
  for (const name of ["attentionItems", "shortWhen", "timerChips", "scheduleByHour", "scheduleSummary", "RUN_NOTES"]) {
    assert.ok(name in dash, `dash.js не отдаёт ${name}`);
    assert.match(app, new RegExp(`\\b${name}\\b`));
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
  assert.deepEqual([...items[0].warnings], ["нет токена"]);
  assert.equal(items[0].tag, "");
});

test("предупреждения реестра — полным списком", () => {
  const agent = {
    engine: "codex", tokenSet: false, access: { ok: true, warnings: ["a", "b", "c"], risks: ["a", "b"], guard: { state: "drift" } },
    bridge: { authFailure: true, isolation: { ok: false } },
  };
  assert.deepEqual([...dash.registryWarnings(agent)], [
    "нет токена", "доступ: 2 риска", "доступ изменён в обход панели", "нужен вход в Codex", "агент не запустился из‑за ошибки проверки защиты",
  ]);
  assert.deepEqual([...dash.registryWarnings(healthyRegistry())], []);
  assert.deepEqual([...dash.registryWarnings({ ...healthyRegistry(), access: { ok: false } })], ["доступ не читается"]);
  // Группа по белому списку — режим работы, а не ошибка: пояснения есть, рисков нет — не зовём.
  assert.deepEqual([...dash.registryWarnings({ ...healthyRegistry(), access: { ok: true, warnings: ["a", "b", "c"], risks: [] } })], []);
});

test("лимит подписки: в «Требуют внимания» — строка сервера со сроком, кнопка ведёт на страницу агента", () => {
  const entry = { state: "limit", label: "ЛИМИТ", limit: { until: "2026-12-28T01:09:00.000Z", engine: "codex", message: "Лимит ChatGPT закончился — агент ответит после 04:09" } };
  const [item] = dash.attentionItems([{ key: "codex:x", name: "x", entry, registry: healthyRegistry("codex") }], AGENT_STATES);
  assert.equal(item.hint, entry.limit.message);
  assert.equal(item.fix.page, "agent");
  const [plain] = dash.attentionItems([{ key: "codex:x", name: "x", entry: { state: "limit", label: "ЛИМИТ" }, registry: healthyRegistry("codex") }], AGENT_STATES);
  assert.equal(plain.hint, AGENT_STATES.find((s) => s.code === "limit").hint, "срока нет — подсказка состояния");
});

test("защита Codex не подтвердилась — кнопка чинит запуском, а не ведёт в настройки", () => {
  const registry = { ...healthyRegistry("codex"), bridge: { isolation: { ok: false } } };
  const [down] = dash.attentionItems([{ key: "codex:x", name: "x", entry: { state: "stopped" }, registry }], AGENT_STATES);
  assert.deepEqual({ ...down.fix }, { action: "start" }, "не запущен — «Запустить»");
  const [alive] = dash.attentionItems([{ key: "codex:x", name: "x", entry: { state: "idle", pid: 7 }, registry }], AGENT_STATES);
  assert.deepEqual({ ...alive.fix }, { action: "restart" }, "жив — «Перезапустить»");
  assert.equal(down.hint, "агент не запустился из‑за ошибки проверки защиты");
});

test("колонка таймеров: действующие по сроку, пауза следом, закончившиеся не показываются", () => {
  const now = new Date(2026, 9, 31, 14, 58);
  const at = (d, h, m) => new Date(2026, 9, d, h, m).toISOString();
  const timers = [
    { id: "t-1", agent: "a", title: "поздний", enabled: true, nextFireAt: at(31, 18, 0) },
    { id: "t-2", agent: "a", title: "пауза", enabled: false, nextFireAt: at(31, 9, 0) },
    { id: "t-3", agent: "a", title: "ранний", enabled: true, nextFireAt: at(31, 15, 5), status: "failed" },
    { id: "t-4", agent: "a", title: "кончился", enabled: true, nextFireAt: at(31, 10, 0), status: "finished" },
    { id: "t-5", agent: "b", title: "чужой", enabled: true, nextFireAt: at(31, 11, 0) },
    { id: "t-6", agent: "a", title: "завтра", enabled: true, nextFireAt: at(32, 9, 0) },
  ];
  const chips = dash.timerChips(timers, "a", now);
  assert.deepEqual(chips.map((c) => `${c.when} ${c.title}${c.paused ? " p" : ""}${c.failed ? " f" : ""}`),
    ["15:05 ранний f", "18:00 поздний", "вс 09:00 завтра", "09:00 пауза p"]);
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
  assert.deepEqual([...hours].map((b) => `${b.label}:${b.runs.map((r) => `${r.title}${r.past ? "-" : "+"}${r.nowBefore ? "|" : ""}`).join(",")}`),
    ["09:00:a-,b-", "14:00:c-", "15:00:d+|,e+", "23:00:f+"]);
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
  assert.equal(dash.wizardFirstProblem({ ...ok, token: "" }, ctx).step, "bot", "«Создать» возвращает на шаг с ошибкой");
});

test("страница не зовёт prompt(): в программе Liver (Electron) его нет — код спрашивает своё окно", () => {
  for (const file of ["app.js", "dash.js", "welcome.js", "i18n.js", "chatview.js", "terminals.js"]) {
    const text = read(`web-panel/public/${file}`).replace(/\/\/.*$/gm, "");
    assert.doesNotMatch(text, /(?:window\.|\b)prompt\s*\(/, `${file}: prompt()`);
  }
  assert.match(read("web-panel/public/app.js"), /const code = await askCode\(/);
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
  // «простаивает с вчера 23:59» помещается в колонку состояния.
  assert.equal((css.match(/minmax\(160px, 1\.3fr\) 190px/g) ?? []).length, 3);
});

test("полоса консолей внизу не закрывает сообщения и боковое меню; её шапка — одной высоты", () => {
  const css = read("web-panel/public/style.css");
  const zIndex = (rule) => Number(/z-index:\s*(\d+)/.exec(rule)?.[1]);
  const dock = cssRule(css, ".term-dock");
  const toast = cssRule(css, ".toast");
  assert.match(toast, /bottom: calc\(24px \+ var\(--term-dock, 0px\)\)/, "сообщение — над полосой");
  assert.ok(zIndex(toast) > zIndex(dock), "и поверх неё");
  assert.match(cssRule(css, ".side"), /bottom: var\(--term-dock, 0px\)/, "боковое меню кончается над полосой");
  // Шапка дока не листается вверх-вниз и не сужается (жалоба владельца 04.12.2026): вкладки —
  // своей полосой, листаемой вбок без полосы прокрутки.
  assert.match(cssRule(css, ".term-bar"), /height: 44px;[^}]*overflow: hidden/);
  assert.match(cssRule(css, ".term-tabs"), /overflow-x: auto; overflow-y: hidden; scrollbar-width: none/);
  assert.match(cssRule(css, ".term-label"), /flex: none/, "подпись «Консоли» не налезает на вкладки");
  // Высота свёрнутой полосы в terminals.js — та же, что в style.css.
  const collapsed = /\.term-dock\.collapsed \{ height: (\d+)px; \}/.exec(css)?.[1];
  assert.match(read("web-panel/public/terminals.js"), new RegExp(`const COLLAPSED_HEIGHT = ${collapsed};`));
});

test("консоли рисуют подписи после загрузки словаря, а не ключами", () => {
  const terminals = read("web-panel/public/terminals.js");
  // Элементы полосы создаются при загрузке скрипта, когда словаря ещё нет: без подписей.
  const created = terminals.split("\n").filter((line) => /^\s*const (bar|tabsEl|body|empty|handle) = h\(/.test(line));
  assert.equal(created.length, 5);
  for (const line of created) assert.doesNotMatch(line, /\bt\(/, line.trim());
  assert.match(terminals, /function paintBar\(\) \{\s*tabsEl\.setAttribute\("aria-label", t\("terminal\.title"\)\);\s*handle\.setAttribute\("aria-label", t\("terminal\.resize"\)\);/);
  assert.match(terminals, /i18nReady\.then\(\(\) => \{\s*poll\(\);\s*setInterval\(poll, POLL_MS\);/, "опрос — когда словарь загружен");
  assert.match(read("web-panel/public/app.js"), /translateStatic\(\);\s*i18nLoaded\(\);/);
});

test("консоли: «Печать — по коду» — кнопка, что просит код; где открывать агентов — в «Настройках»; пустой экран — с пояснением", () => {
  const terminals = read("web-panel/public/terminals.js");
  assert.match(terminals, /class: "small term-lock", type: "button"[^\n]*onclick: \(e\) => unlockTyping/, "замок нажимается");
  assert.match(terminals, /askCode\(t\("terminal\.code_prompt"\)\)[\s\S]*api\("POST", "\/api\/elevate"/, "код открывает печать");
  assert.doesNotMatch(terminals, /consoles-mode/, "переключатель режима — не в полосе консолей");
  assert.match(read("web-panel/public/app.js"), /api\("PUT", "\/api\/consoles-mode"/, "он в «Настройках»");
  assert.match(terminals, /t\("terminal\.blank"\)/, "пустая консоль — не белое поле");
});

test("консоль в окне: отчёты фокуса и мыши не ввод человека и не повод спрашивать код", () => {
  const E = String.fromCharCode(27);
  // Агент (Claude Code) включает отчёты фокуса: окно слало бы ESC [ I / ESC [ O на каждое
  // переключение окна, панель принимала это за печать и спрашивала код 2FA (04.12.2026).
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

test("разговоры чатов: какой чат показать и как подписать запись; во вкладке — чаты вместо строки роутера", () => {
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
  const terminals = read("web-panel/public/terminals.js");
  assert.match(terminals, /Boolean\(item\?\.chatsOnly\) \|\| \(Boolean\(item\?\.perChat\) && \(views\.get\(item\.id\) \?\? "chats"\) === "chats"\)/, "у агента «сессия на чат» вкладка по умолчанию — чаты");
  assert.match(terminals, /window\.ChatView\.create\(\{ agentId: item\.agentId \}\)/);
  assert.match(terminals, /t\("chatview\.tab_console"\)/, "консоль роутера — по кнопке");
  assert.match(read("web-panel/public/app.js"), /window\.ChatView\.openDialog\(/, "и из карточки «Чаты» — когда консоли в Windows Terminal");
  assert.match(read("web-panel/public/chatview.js"), /const POLL_MS = 2000;/);
});
