// Сцены осмотра страниц панели (ui-walk.mjs): каждая страница, карточка и окно — в каждом
// состоянии. Сцена: { id, hash, api, seed, act, card }. api — чем подменить ответы сервера
// (ui-world.mjs, walkPrelude), act — что сделать на странице, card — на что смотреть (снимок этой
// карточки отдельно). Функции api и act исполняются В СТРАНИЦЕ: снаружи ничего не берут, кроме W и
// глобального кода страницы. Новое состояние карточки — новая сцена здесь.

/* global document, location, localStorage, window, t, state, fleet, update, wizard, accounts, render, dash, updateDashboard, openLog, askCode, openUpdateDialog,
   openNoticeDialog, openProblemsDialog, showRestartFailed, openPauseDialog, openStopDialog, showStopped, openTimerDialog, openTimerById, openEnrollDialog, chooseLanguage, openNotices, i18n,
   toast, $view, LiverDock, LiverCard */

import { readFileSync } from "node:fs";

const STATES = JSON.parse(readFileSync(new URL("../../console-core/agent-states.json", import.meta.url), "utf8")).states.map((s) => s.code);
const ENGINE_AGENTS = { claude: "shop-content", codex: "shop-images", deepseek: "shop-prices", local: "trips-notes", perchat: "trips-planner" };
const scenes = [];
const scene = (id, spec = {}) => { scenes.push({ id, hash: "/", ...spec }); };
/** Подмена со значением из Node: ответ исполняется в странице и снаружи его не видит. */
const withValue = (value, fn) => { const text = `(d, body, W) => (${fn.toString()})(d, ${JSON.stringify(value)}, W)`; return { toString: () => text, isSource: true }; };
/** Ответ сцены целиком её: настоящий сервер о таком не знает и ответил бы отказом. */
const alone = (fn) => { const text = `Object.assign(${fn.toString()}, { alone: true })`; return { toString: () => text, isSource: true }; };

// --- Обзор --------------------------------------------------------------------------------
const noAgents = (d) => ({ ...d, agents: [], timers: [] });
const fresh = (d) => ({ ...d, agents: [], projects: [], timers: [], guard: { ...d.guard, enrolled: false, ownerSet: false, ownerUserId: "" } });
const emptyFleet = (d) => ({ ...d, agents: [] });
scene("overview");
scene("first-steps-service", { api: { "GET /api/state": fresh, "GET /api/status": (d, _, W) => W.down({ ...d, agents: [] }, "not-started") } });
scene("first-steps-service-starting", { api: { "GET /api/state": fresh, "GET /api/status": (d, _, W) => W.down({ ...d, agents: [] }, "starting") } });
scene("first-steps-guard", { api: { "GET /api/state": fresh, "GET /api/status": emptyFleet } });
scene("first-steps-project", { api: { "GET /api/state": (d) => ({ ...d, agents: [], projects: [], timers: [] }), "GET /api/status": emptyFleet } });
scene("first-steps-agent", { api: { "GET /api/state": noAgents, "GET /api/status": emptyFleet } });
scene("first-steps-access", { api: { "GET /api/state": (d) => ({ ...d, timers: [], agents: d.agents.slice(0, 1).map((a) => ({ ...a, access: { ...a.access, allowFrom: [] } })) }), "GET /api/status": (d) => ({ ...d, agents: d.agents.slice(0, 1) }) } });
scene("overview-many", { api: {
  "GET /api/state": (d, _, W) => ({ ...d, agents: Array.from({ length: 30 }, (_, i) => ({ ...d.agents[i % 6], id: `many-${i}`, key: `${d.agents[i % 6].engine}:many-${i}`, purpose: `${d.agents[i % 6].purpose} ${i + 1}${i % 7 === 3 ? W.say(" с очень длинным названием, которое не помещается в колонку", " with a very long name that does not fit the column") : ""}` })) }),
  "GET /api/status": (d, _, W) => ({ ...d, agents: Array.from({ length: 30 }, (_, i) => { const copy = { ...d, agents: [{ ...d.agents[i % 6] }] }; W.state(copy, d.agents[i % 6].key.split(":")[1], d.states[i % d.states.length].code); return { ...copy.agents[0], key: `${d.agents[i % 6].kind}:many-${i}`, chats: null }; }) }),
} });
scene("overview-awake-only", { seed: { "liver.dash.awake": "1" } });
scene("overview-nothing-found", { act: () => { dash.q = "zzzz"; updateDashboard(); } });
scene("overview-filter-idle", { act: () => { dash.filter = "idle"; updateDashboard(); } });
scene("overview-collapsed", { act: () => document.getElementById("dash-collapse").click() });
scene("overview-row-menu", { widths: [720], act: () => [...document.querySelectorAll(".agent-row .more-btn")].find((b) => b.offsetWidth)?.click() });
scene("overview-side-mini", { act: () => document.getElementById("side-collapse").click() });
scene("overview-nav-open", { act: () => document.getElementById("nav-toggle").click(), widths: [720] });
scene("overview-attention", { api: {
  "GET /api/state": (d) => { d.agents[1].tokenSet = false; d.agents[3].access.risks = ["?"]; d.agents[4].access = { ok: false, error: t("server.access_unreadable", { error: "JSON" }), guard: null }; return d; },
  "GET /api/status": (d, _, W) => { W.state(d, "shop-support", "need-login"); W.state(d, "shop-content", "need-token"); W.state(d, "shop-images", "crash-loop"); W.state(d, "trips-notes", "api-stall"); return d; },
}, act: () => { dash.filter = "attention"; updateDashboard(); } });
scene("overview-no-2fa", { api: { "GET /api/state": (d) => ({ ...d, guard: { ...d.guard, enrolled: false } }) } });
scene("overview-outdated", { api: { "GET /api/state": (d) => ({ ...d, outdated: true }) } });
scene("overview-timers-error", { api: { "GET /api/state": (d) => ({ ...d, timersError: t("server.access_unreadable", { error: "JSON" }), timers: [] }) } });
for (const reason of ["not-started", "starting", "process-gone", "stale", "unreadable", "moving"]) {
  scene(`service-${reason}`, { api: { "GET /api/status": withValue(reason, (d, why, W) => W.down(d, why)) } });
}
scene("accounts-off", { api: { "GET /api/accounts": { claude: { installed: true, connected: false, plan: "" }, codex: { installed: true, available: false, connected: false, plan: "" } } } });
scene("accounts-usage", { api: { "GET /api/accounts": (d) => {
  const at = (h) => Math.round(Date.now() / 1000 + h * 3600);
  d.claude.usage = { five_hour: { used_percentage: 97, resets_at: at(2) }, seven_day: { used_percentage: 61, resets_at: at(70) }, stale: true, age_minutes: 190 };
  return d;
} } });

// --- Пауза, обновление, остановка ------------------------------------------------------------
const paused = { active: true, resuming: false, until: null, program: null, programSeen: false, endedAt: null, minutes: 42, modelServer: true, limit: 2, toResume: 2, resumed: 0 };
for (const [id, fields] of [["manual", {}], ["until", { until: "soon" }], ["program", { program: "editor.exe", programSeen: true }], ["program-wait", { program: "editor.exe" }], ["resuming", { active: false, resuming: true, resumed: 1 }]]) {
  scene(`pause-${id}`, { api: { "GET /api/status": withValue({ ...paused, ...fields }, (d, pause, W) => {
    d.pause = { ...pause, since: W.ago(42), until: pause.until ? new Date(Date.now() + 5400_000).toISOString() : null,
      agents: [{ key: "claude:shop-support", name: d.agents[0].role, kind: "claude", was: "working", background: [], status: "waiting", resume: true }, { key: "claude:shop-content", name: d.agents[1].role, kind: "claude", was: "background", background: ["npm run build"], status: "waiting", resume: true }] };
    return d;
  }) } });
}
scene("pause-dialog", { act: () => openPauseDialog() });
scene("pause-dialog-until", { act: () => { openPauseDialog(); document.querySelectorAll(".pause-dialog .choice")[1].click(); } });
scene("pause-dialog-program", { act: () => { openPauseDialog(); document.querySelectorAll(".pause-dialog .choice")[2].click(); document.querySelector(".pause-dialog .danger-solid").click(); } });

const patch = { supported: true, current: "1.3052.0", latest: "1.3060.0", available: true, kind: "patch", patchTarget: "1.3060.0", target: "a".repeat(40), count: 8, problems: [], installPending: null, auto: false, autoNotice: null, autoFailed: null };
const NOTES = { ru: "— Таймеры: следующий запуск виден сразу\n— Голос: быстрее на видеокарте", en: "— Timers: the next run is visible at once\n— Voice: faster on a graphics card" };
const updateScene = (id, fields, rest = {}) => scene(`update-${id}`, { ...rest, api: { "GET /api/update": withValue({ ...patch, ...fields, notesBy: NOTES }, (d, v, W) => ({ ...v, notes: W.ru ? v.notesBy.ru : v.notesBy.en,
  ...(v.autoNotice ? { autoNotice: { ...v.autoNotice, notes: W.ru ? v.notesBy.ru : v.notesBy.en } } : {}),
  ...(v.errorKey ? { error: t(v.errorKey, { error: "git", files: "app.js" }) } : {}), ...(v.pendingKey ? { installPending: { error: t(v.pendingKey, { error: "git", files: "app.js" }) } } : {}),
  ...(v.failedKey ? { autoFailed: { version: "1.3060.0", error: t(v.failedKey, { error: "git", files: "app.js" }) } } : {}), ...(v.problemKey ? { problems: [t(v.problemKey, { current: "1.3052", dir: "C:\\Liver\\kept" })] } : {}) })) } });
updateScene("patch", {});
updateScene("release", { kind: "release", latest: "2.0.0" });
updateScene("installing", { available: false, pendingKey: null, installPending: { error: "" } });
updateScene("install-failed", { available: false, pendingKey: "update.dirty" });
updateScene("auto-done", { available: false, autoNotice: { from: "1.3052.0", to: "1.3060.0" } });
updateScene("problem", { available: false, problemKey: "update.recovered" });
updateScene("dialog", {}, { act: () => openUpdateDialog() });
updateScene("dialog-release", { kind: "release", latest: "2.0.0", rewritten: true }, { act: () => openUpdateDialog() });
updateScene("dialog-pending", { available: false, pendingKey: "update.dirty" }, { act: () => document.querySelector(".update-pending").click() });
updateScene("dialog-auto-failed", { auto: true, failedKey: "update.dirty" }, { act: () => openUpdateDialog() });
updateScene("dialog-auto-done", { available: false, autoNotice: { from: "1.3052.0", to: "1.3060.0" } }, { act: () => openNoticeDialog() });
updateScene("dialog-problem", { available: false, problemKey: "update.recovered_kept" }, { act: () => openProblemsDialog() });
scene("update-restart-failed", { act: () => showRestartFailed() });
scene("stop-dialog", { act: () => openStopDialog() });
scene("stop-dialog-all", { act: () => { openStopDialog(); document.querySelectorAll(".stop-dialog .choice")[1].click(); } });
scene("stop-dialog-no-service", { api: { "GET /api/status": (d, _, W) => W.down(d, "not-started") }, act: () => openStopDialog() });
scene("stopped-all", { act: () => showStopped({ agents: true, agentsStopped: true, steps: [], launch: { shortcut: "C:\\Users\\name\\Desktop\\Liver.lnk", file: "C:\\Liver\\install\\Liver.cmd", browser: false } }) });
scene("stopped-partial", { act: () => showStopped({ agents: true, agentsStopped: false, steps: [{ ok: false, message: t("server.supervisor_not_running") }], launch: { command: "liver", browser: false } }) });
scene("stopped-browser", { act: () => showStopped({ agents: false, agentsStopped: false, steps: [], launch: { browser: true, shortcut: null, command: "node /opt/Liver/web-panel/open.mjs --browser" } }) });
scene("code-dialog", { act: () => { askCode(t("guard.code_prompt")); } });
scene("toast-error", { act: () => toast(t("server.supervisor_not_running"), true) });

// --- Карточка агента и страница агента ---------------------------------------------------------
const feed = {
  "GET /api/agents/*/activity": alone((d, _, W) => ({ cursor: "1", reset: true, now: { kind: "step", text: W.say("Читает таблицу заказов", "Reading the order table"), since: W.ago(1) }, entries: [
    { id: "1", time: W.ago(9), kind: "turn", text: W.say("Сообщение от Анны", "A message from Anna"), turn: 1 }, { id: "2", time: W.ago(9), kind: "in", text: W.say("Где мой заказ 1042?", "Where is my order 1042?"), turn: 1 },
    { id: "3", time: W.ago(8), kind: "step", text: W.say("Ищет заказ 1042", "Looks for order 1042"), detail: "cd shop && grep -rn 1042 orders --include=*.csv | sort | head -20", turn: 1 }, { id: "4", time: W.ago(8), kind: "out", text: W.say("Заказ в пути, приедет завтра.", "It is on the way and arrives tomorrow."), turn: 1 },
    { id: "5", time: W.ago(3), kind: "turn", text: W.say("Таймер «Новые заказы»", "Timer “New orders”"), turn: 2 }, { id: "6", time: W.ago(2), kind: "error", text: t("activity.error.unknown"), turn: 2 }] })),
  "GET /api/agents/*/chats": alone((d, _, W) => ({ chats: [
    { key: "dm-100000001", owner: true, state: "idle", stateLabel: t("state.idle.label"), queue: 0, lastActivity: W.ago(12) },
    { key: "grp-1001000000001", label: W.say("Команда магазина", "Shop team"), state: "loop-paused", stateLabel: t("state.loop-paused.label"), queue: 3, lastActivity: W.ago(300) }] })),
  "GET /api/agents/*/chats/*/transcript": alone((d, _, W) => ({ key: "dm-100000001", available: true, sessionId: "s", cursor: 10, reset: true, entries: [
    { role: "user", kind: "text", at: W.ago(14), text: W.say("Какие планы на выходные?", "Any plans for the weekend?") }, { role: "assistant", kind: "thinking", at: W.ago(14), text: W.say("Посмотрю погоду и поезда.", "Check the weather and the trains.") },
    { role: "assistant", kind: "tool", at: W.ago(13), name: "WebSearch", text: "weather" }, { role: "assistant", kind: "reply", at: W.ago(12), text: W.say("В субботу солнечно, поезд в 9:40.", "Saturday is sunny, the train leaves at 9:40.") }] })),
  "GET /api/agents/*/bot": { ok: true, username: "my_helper_bot", name: "Helper" },
  "GET /api/terminals": (d) => ({ ...d, platform: "win32", supported: true, mode: "liver", typing: true, terminals: [{ id: "c-support", agentId: "shop-support", kind: "claude", title: "shop-support" }, { id: "c-content", agentId: "shop-content", kind: "claude", title: "shop-content" }] }),
  "GET /api/terminals/*/stream": { $stream: [{ type: "snapshot", cols: 100, rows: 40, data: "\u001b[1m> orders\u001b[0m\r\n  Reading the table\r\n" }] },
};
const withStatus = (code, id, extra = {}) => ({ ...feed, "GET /api/status": withValue({ code, id, extra }, (d, v, W) => {
  const limit = v.code === "limit" ? { until: new Date(Date.now() + 7200_000).toISOString(), engine: v.id === "shop-images" ? "codex" : "claude", message: t("limit.attention.until", { service: v.id === "shop-images" ? "Codex" : "Claude", time: "15:00" }) } : null;
  W.state(d, v.id, v.code, { limit, ...v.extra });
  return d;
}) });
const openCard = (id, tab) => ({ hash: `/?agent=${id}`, act: withAct(tab, (name) => { LiverCard.restore({ open: true, tab: name }); }) });
function withAct(value, fn) { const text = `() => (${fn.toString()})(${JSON.stringify(value)})`; return { toString: () => text, isSource: true }; }
for (const [engine, id] of Object.entries(ENGINE_AGENTS)) {
  for (const tab of ["overview", "chat", "timers", "history"]) scene(`card-${engine}-${tab}`, { api: feed, ...openCard(id, tab) });
  scene(`agent-${engine}`, { api: feed, hash: `/agent/${id}`, act: () => { for (const more of $view.querySelectorAll("details")) more.open = true; } });
}
scene("card-work-tab", { api: feed, ...openCard("shop-content", "work"), widths: [720] });
scene("card-wide", { api: feed, hash: "/?agent=shop-content", act: () => { LiverCard.restore({ open: true, tab: "overview" }); document.querySelector('[data-act="wide"]')?.click(); } });
for (const code of STATES) {
  const id = ["isolation-blocked", "access-blocked"].includes(code) ? "shop-images" : ["loop-paused", "permission-wait", "queued"].includes(code) ? "trips-planner" : ["reserve", "online"].includes(code) ? null : "shop-support";
  if (!id) { scene(`state-${code}`, { api: { "GET /api/status": withValue(code, (d, state, W) => { W.state(d, "desk", state); return d; }) } }); continue; }
  scene(`state-${code}`, { api: withStatus(code, id), ...openCard(id, "overview") });
  scene(`agent-state-${code}`, { api: withStatus(code, id), hash: `/agent/${id}` });
}
scene("state-need-login-codex", { api: { ...withStatus("need-login", "shop-images"), "GET /api/state": (d) => { d.agents[2].bridge = { ...d.agents[2].bridge, authFailure: true }; return d; } }, ...openCard("shop-images", "overview") });
scene("state-login-restart-codex", { api: { ...withStatus("need-login", "shop-images"), "GET /api/state": (d) => { d.agents[2].bridge = { ...d.agents[2].bridge, authFailure: true, loginRestart: true }; return d; } }, ...openCard("shop-images", "overview") });
scene("state-limit-codex", { api: withStatus("limit", "shop-images"), ...openCard("shop-images", "overview") });
scene("card-no-history", { api: { ...feed, "GET /api/agents/*/history": { entries: [], more: false }, "GET /api/agents/*/activity": { cursor: "0", reset: true, entries: [], now: null } }, ...openCard("shop-content", "history") });
scene("card-no-messages", { api: { ...feed, "GET /api/agents/*/activity": { cursor: "0", reset: true, entries: [], now: null } }, ...openCard("shop-content", "chat") });

const agentScene = (id, agent, change, rest = {}) => scene(`agent-${id}`, { hash: `/agent/${agent}`, ...rest, api: { ...feed, ...rest.api, "GET /api/state": withValue(agent, change) } });
agentScene("no-token", "shop-content", (d, id) => { d.agents.find((a) => a.id === id).tokenSet = false; return d; });
agentScene("off", "shop-content", (d, id) => { d.agents.find((a) => a.id === id).enabled = false; return d; });
agentScene("no-2fa", "shop-content", (d) => { d.guard.enrolled = false; return d; });
agentScene("nobody-allowed", "shop-content", (d, id) => { d.agents.find((a) => a.id === id).access.allowFrom = []; return d; });
agentScene("access-unreadable", "shop-content", (d, id) => { d.agents.find((a) => a.id === id).access = { ok: false, error: t("server.access_unreadable", { error: "JSON" }), guard: null }; return d; });
for (const kind of ["drift", "unapproved", "tampered", "narrowed", "pending"]) {
  scene(`agent-access-${kind}`, { hash: "/agent/shop-content?focus=access", card: "#access", api: { ...feed, "GET /api/state": withValue(kind, (d, state) => {
    const access = d.agents.find((a) => a.id === "shop-content").access;
    const changes = [t("guard.change.dm_added", { ids: "100000009" })];
    access.guard = { state: state === "pending" ? "approved" : state, changes, approvedAt: null, pending: state === "pending" ? { detectedAt: null, changes } : null, approve: { source: state === "pending" ? "pending" : "file", changes, hash: "x" } };
    return d;
  }) } });
}
for (const [engine, id] of [["claude", "shop-content"], ["codex", "shop-images"], ["perchat", "trips-planner"]]) {
  scene(`agent-groups-${engine}`, { hash: `/agent/${id}?focus=access`, card: "#access", act: () => { for (const more of $view.querySelectorAll("#access details")) more.open = true; }, api: { ...feed, "GET /api/state": withValue(id, (d, agentId, W) => {
    const agent = d.agents.find((a) => a.id === agentId);
    Object.assign(agent.access, { pendingCount: 2, groups: [{ id: "-1001000000001", requireMention: true, allowFrom: ["100000001"] }, { id: "-1001000000002", requireMention: false, allowFrom: [] }],
      seenGroups: [{ id: "-1001000000003", title: W.say("Соседи по дому", "House neighbours"), lastSeen: W.ago(90) }] });
    if (agent.bridge) agent.bridge = { ...agent.bridge, groupPrivacy: true, groupPauses: [{ chat: "-1001000000002", droppedAt: W.ago(30) }] };
    return d;
  }) } });
}
agentScene("isolation-failed", "shop-images", (d, id, W) => { const a = d.agents.find((x) => x.id === id); a.bridge = { ...a.bridge, isolation: { ok: false, at: W.ago(5), checked: 6, problems: [W.say("Файл соседнего проекта прочитался", "A file of another project was readable")] } }; return d; });
agentScene("isolation-ok", "shop-images", (d, id, W) => { const a = d.agents.find((x) => x.id === id); a.bridge = { ...a.bridge, isolation: { ok: true, at: W.ago(5), checked: 6, problems: [] } }; return d; });
scene("agent-unknown", { hash: "/agent/nobody" });
scene("agent-service-down", { hash: "/agent/shop-content", api: { ...feed, "GET /api/status": (d, _, W) => W.down(d, "process-gone") } });
scene("log-dialog", { api: { "GET /api/logs/*/*": (d, _, W) => ({ available: true, entries: [{ at: W.ago(9), who: "in", text: W.say("Где мой заказ 1042?", "Where is my order 1042?") }, { at: W.ago(8), who: "agent", text: W.say("Заказ в пути.", "It is on the way.") }] }) }, act: () => openLog("claude:shop-content", state.agents[1].purpose) });
scene("log-dialog-server", { act: () => openLog("claude:shop-content", state.agents[1].purpose) });
scene("switch-engine", { hash: "/agent/shop-content", api: { ...feed, "GET /api/state": (d) => { d.deepseek = { ...d.deepseek, enabled: true, keySaved: true }; d.localModels = { ...d.localModels, enabled: true, platform: "win32", server: { running: true, state: "ready" }, models: [{ id: "qwen3.5-9b", label: "Qwen3.5 9B" }] }; return d; } },
  act: async () => { const engines = [...document.querySelectorAll("#agent-engine .choice, #agent-engine select")]; if (engines[0]?.tagName === "SELECT") { engines[0].selectedIndex = 1; engines[0].dispatchEvent(new window.Event("change", { bubbles: true })); } else engines.at(-1)?.click(); } });

// --- Ящик «Работа агента» --------------------------------------------------------------------
const openDock = { "liver.drawer.open": "1" };
scene("dock-activity", { api: feed, seed: openDock, hash: "/?agent=shop-support", fixed: true });
scene("dock-console", { api: feed, seed: { ...openDock, "liver.drawer.view": "console" }, hash: "/agent/shop-support", fixed: true });
scene("dock-locked", { api: { ...feed, "GET /api/terminals": (d) => ({ ...d, platform: "win32", supported: true, mode: "liver", typing: false, terminals: [{ id: "c-support", agentId: "shop-support", kind: "claude", title: "shop-support" }] }) }, seed: { ...openDock, "liver.drawer.view": "console" }, hash: "/?agent=shop-support", fixed: true });
scene("dock-per-chat", { api: feed, seed: openDock, hash: "/?agent=trips-planner", fixed: true });
scene("dock-asleep", { api: feed, seed: openDock, hash: "/?agent=shop-images", fixed: true });
scene("dock-outside", { api: { ...feed, "GET /api/terminals": (d) => ({ ...d, platform: "win32", supported: true, mode: "terminal", typing: true, terminals: [] }) }, seed: openDock, hash: "/?agent=shop-support", fixed: true });
scene("dock-unsupported", { api: { ...feed, "GET /api/terminals": (d) => ({ ...d, platform: "linux", supported: false, terminals: [] }) }, seed: openDock, hash: "/?agent=shop-support", fixed: true });
scene("dock-login", { api: { ...feed, "GET /api/terminals": (d) => ({ ...d, platform: "linux", supported: true, terminals: [{ id: "login", kind: "login", title: "Claude" }] }) }, act: () => window.dispatchEvent(new window.CustomEvent("liver:open-terminal", { detail: "login" })), fixed: true });

// --- Новый агент --------------------------------------------------------------------------------
const engines = { "GET /api/state": (d) => { d.deepseek = { ...d.deepseek, enabled: true, keySaved: true, label: "DeepSeek" }; d.localModels = { ...d.localModels, enabled: true, platform: "win32", server: { running: true, state: "ready" }, models: [{ id: "qwen3.5-9b", label: "Qwen3.5 9B" }] }; return d; } };
const step = (name, fields = {}) => withAct({ name, fields }, ({ name: at, fields: own }) => {
  Object.assign(wizard.draft, { engine: "claude", purpose: state.agents[0].purpose, token: "", model: "claude-sonnet-5-6", ...own });
  wizard.step = at;
  const problem = own.problem;
  if (problem) { const foot = () => document.querySelector(".wz-foot .primary"); render(); return new Promise((done) => { setTimeout(() => { foot()?.click(); done(); }, 200); }); }
  return render();
});
scene("wizard-engine", { hash: "/new-agent" });
scene("wizard-engine-problem", { hash: "/new-agent", act: () => document.querySelector(".wz-foot .primary").click() });
scene("wizard-engine-off-accounts", { hash: "/new-agent", api: { "GET /api/accounts": { claude: { installed: true, connected: false, plan: "" }, codex: { installed: false, available: false, connected: false, plan: "" } } } });
scene("wizard-engine-local", { hash: "/new-agent", api: engines, act: () => document.querySelector('.choice[data-engine="local"]').click() });
scene("wizard-engine-deepseek", { hash: "/new-agent", api: engines, act: () => { document.querySelector('.choice[data-engine="deepseek"]').click(); document.querySelector(".wz-foot .primary").click(); } });
for (const name of ["name", "project", "bot", "access", "model", "review"]) scene(`wizard-${name}`, { hash: "/new-agent", act: step(name) });
scene("wizard-name-problem", { hash: "/new-agent", act: step("name", { purpose: "", problem: true }) });
scene("wizard-project-new", { hash: "/new-agent", act: step("project", { newProject: true }) });
scene("wizard-bot-found", { hash: "/new-agent", act: step("bot", { token: "1", tokenCheck: { ok: true, username: "my_helper_bot", name: "Helper" } }) });
scene("wizard-bot-problem", { hash: "/new-agent", act: step("bot", { token: "1", problem: true }) });
scene("wizard-access-nobody", { hash: "/new-agent", act: step("access", { users: "" }) });
scene("wizard-access-codex", { hash: "/new-agent", act: step("access", { engine: "codex", users: "100000002" }) });
for (const engine of ["codex", "deepseek", "local"]) scene(`wizard-model-${engine}`, { hash: "/new-agent", api: engines, act: step("model", { engine, cloudConsent: true, localRisk: true }) });
scene("wizard-review-codex", { hash: "/new-agent", act: step("review", { engine: "codex", token: "1", tokenCheck: { ok: true, username: "my_helper_bot" } }) });
scene("wizard-done", { hash: "/new-agent", act: () => { wizard.created = { id: "shop-content", name: "Content", username: "my_helper_bot", users: 1 }; window.__uiWalkDone = true; $view.querySelector(".wz").replaceChildren(...window.wizardDone(wizard.created)); } });
scene("wizard-done-nobody", { hash: "/new-agent", act: () => { wizard.created = { id: "shop-content", name: "Content", username: "", users: 0 }; $view.querySelector(".wz").replaceChildren(...window.wizardDone(wizard.created)); } });

// --- Таймеры и расписание -------------------------------------------------------------------------
const noDaemon = { "GET /api/timers": (d) => ({ ...d, daemon: { ...d.daemon, alive: false, running: false } }), "GET /api/timers/today": (d) => ({ ...d, daemon: { ...d.daemon, alive: false, running: false } }), "GET /api/state": (d) => ({ ...d, timersDaemon: { ...d.timersDaemon, alive: false, running: false } }) };
const oddTimers = { "GET /api/timers": (d, _, W) => {
  const states = ["on", "paused", "ended", "agent_off", "agent_gone"];
  d.timers.forEach((timer, i) => { timer.state = states[i % states.length]; timer.enabled = timer.state !== "paused"; if (timer.state === "agent_gone") { timer.agentName = timer.agent; timer.projectName = ""; } });
  Object.assign(d.timers[0], { lastResult: { status: "failed", at: W.ago(40), detail: W.say("агент не ответил за 10 минут", "the agent did not answer in 10 minutes") }, lastRun: { status: "failed", at: W.ago(40), detail: W.say("агент не ответил за 10 минут", "the agent did not answer in 10 minutes") }, origin: { kind: "group", chat: "-1001000000001" } });
  Object.assign(d.timers[2], { until: W.ago(1440), nextFireAt: null });
  return d;
} };
scene("timers", { hash: "/timers" });
scene("timers-details", { hash: "/timers", act: () => { for (const b of document.querySelectorAll('[data-act="details"]')) b.click(); } });
scene("timers-states", { hash: "/timers", api: oddTimers });
scene("timers-states-details", { hash: "/timers", api: oddTimers, act: () => { for (const b of document.querySelectorAll('[data-act="details"]')) b.click(); } });
scene("timers-menu", { hash: "/timers", act: () => document.querySelector('[data-act="more"]').click() });
scene("timers-none", { hash: "/timers", api: { "GET /api/timers": (d) => ({ ...d, timers: [] }), "GET /api/state": (d) => ({ ...d, timers: [] }) } });
scene("timers-no-agents", { hash: "/timers", api: { "GET /api/timers": (d) => ({ ...d, timers: [] }), "GET /api/state": noAgents } });
scene("timers-daemon-down", { hash: "/timers", api: noDaemon });
scene("timer-new", { hash: "/timers", act: () => { openTimerDialog(); } });
for (const kind of ["daily", "weekly", "monthly", "every"]) {
  scene(`timer-new-${kind}`, { hash: "/timers", act: withAct(kind, (name) => { const dialog = openTimerDialog(); for (const more of dialog.querySelectorAll("details")) more.open = true; dialog.querySelector(`[data-kind="${name}"]`)?.click(); }) });
}
scene("timer-new-problem", { hash: "/timers", act: () => { openTimerDialog().querySelector('[data-act="save"]').click(); } });
scene("timer-edit", { hash: "/timers", act: () => openTimerById(state.timers[0].id) });
scene("schedule", { hash: "/schedule" });
scene("schedule-empty", { hash: "/schedule", api: { "GET /api/timers/today": (d) => ({ ...d, runs: [], past: [], upcoming: [], entries: [] }), "GET /api/state": (d) => ({ ...d, timers: [] }) } });
scene("schedule-daemon-down", { hash: "/schedule", api: noDaemon });

// --- Проекты, место, доступ --------------------------------------------------------------------------
const openAll = () => { for (const more of $view.querySelectorAll("details")) more.open = true; };
scene("projects", { hash: "/projects" });
scene("projects-details", { hash: "/projects", act: openAll });
scene("projects-none", { hash: "/projects", api: { "GET /api/state": (d) => ({ ...d, projects: [], agents: [], timers: [] }) } });
scene("projects-no-folder", { hash: "/projects", api: { "GET /api/state": (d) => { d.projects[0].workDirExists = false; d.projects[1].agentCount = 0; return d; } } });
scene("disk", { hash: "/disk", act: openAll });
const layout = { available: true, agents: 6, problems: [], moving: false, error: "", failure: null, busy: [], progress: null };
const layoutScene = (id, fields) => scene(`disk-move-${id}`, { hash: "/disk", card: '[data-card="layout"]', api: { "GET /api/layout": { ...layout, ...fields } } });
layoutScene("offer", {});
layoutScene("busy", { busy: [{ key: "claude:shop-support", name: "shop-support" }] });
for (const at of ["launching", "waiting", "stopping", "moving", "starting", "restoring"]) layoutScene(`step-${at}`, { moving: true, progress: { step: at, names: "shop-support", until: new Date(Date.now() + 600_000).toISOString(), done: 2, total: 6, waiting: "shop-support" } });
for (const code of ["busy-timeout", "quit-no-answer", "quit-partial", "service-stayed", "service-unknown", "folder-busy", "agents-alive", "stranded", "other"]) layoutScene(`fail-${code}`, { failure: { code, params: { names: "shop-support", path: "C:\\Liver\\data\\projects\\shop", paths: "C:\\Liver\\data\\projects\\shop", minutes: 15, seconds: 90 }, error: "EBUSY" }, error: "EBUSY" });
scene("privacy", { hash: "/privacy" });
scene("privacy-details", { hash: "/privacy", act: openAll });
scene("privacy-no-2fa", { hash: "/privacy", api: { "GET /api/state": (d) => ({ ...d, guard: { ...d.guard, enrolled: false } }) } });
scene("privacy-code-open", { hash: "/privacy", api: { "GET /api/state": (d) => ({ ...d, guard: { ...d.guard, elevatedUntil: Date.now() + 240_000 } }) } });
scene("privacy-access-kinds", { hash: "/privacy", api: { "GET /api/state": (d) => { d.agents[0].access.dmPolicy = "disabled"; d.agents[1].access.allowFrom = []; d.agents[2].access = { ok: false, error: "JSON", guard: null }; d.agents[3].access.groups = [{ id: "-1001000000001", requireMention: true, allowFrom: [] }]; return d; } } });
scene("enroll-dialog", { api: { "GET /api/state": (d) => ({ ...d, guard: { ...d.guard, enrolled: false, ownerSet: false, ownerUserId: "" } }) }, act: () => openEnrollDialog() });
scene("enroll-dialog-qr", { api: {
  "GET /api/state": (d) => ({ ...d, guard: { ...d.guard, enrolled: false, ownerSet: false, ownerUserId: "" } }),
  "POST /api/guard/enroll": () => ({ qr: (() => { const c = document.createElement("canvas"); c.width = c.height = 9; c.getContext("2d").fillRect(0, 0, 5, 5); return c.toDataURL("image/png"); })(), secret: "ABCD EFGH IJKL MNOP", expiresAt: Date.now() + 600_000 }),
}, act: () => { openEnrollDialog(); document.querySelector(".enroll-dialog .ob-form input").value = "100000001"; document.querySelector(".enroll-dialog .ob-form button.primary").click(); } });

// --- Настройки ------------------------------------------------------------------------------------------
const settings = (id, card, api = {}, rest = {}) => scene(`settings-${id}`, { hash: "/settings", card, api, ...rest });
settings("all", null, {}, { act: openAll });
const elevation = (id, fields) => settings(`elevation-${id}`, '[data-card="elevation"]', { "GET /api/elevation": { supported: true, state: "on", wanted: true, autostart: true, doing: null, ...fields } });
for (const name of ["on", "missing", "restart", "no_admin", "unknown"]) elevation(name, { state: name });
for (const name of ["off", "off_pending"]) elevation(name, { state: name, wanted: false });
for (const doing of ["program", "answer", "tasks"]) elevation(`doing-${doing}`, { doing });
const shellWindow = (id, fields) => settings(`window-${id}`, '[data-card="window"]', { "GET /api/window": { state: "ready", working: false, on: true, canReopen: true, ...fields } });
shellWindow("new", {});
shellWindow("old", { on: false });
shellWindow("absent", { state: "absent" });
shellWindow("working", { working: true });
for (const reason of ["download", "absent", "no_space", "disk", "engine_download", "wrong", "engine", "library", "sandbox", "silent", "start", "window", "failed"]) {
  shellWindow(`failed-${reason}`, { state: "failed", reason, detail: "exit code 1", command: ["library", "engine", "sandbox"].includes(reason) ? "sudo apt install libwebkit2gtk-4.1-0" : null });
}
for (const mode of ["liver", "terminal"]) settings(`consoles-${mode}`, '[data-card="consoles"]', { "GET /api/terminals": withValue(mode, (d, value) => ({ ...d, platform: "win32", supported: true, mode: value })) });
const settingsUpdate = (id, fields) => settings(`update-${id}`, '[data-card="update"]', { "GET /api/update": { ...patch, notes: "", available: false, latest: "1.3052.0", ...fields } });
settingsUpdate("auto-off", {});
settingsUpdate("auto-on", { auto: true });
settingsUpdate("no-git", { supported: false });
settingsUpdate("offline", { failed: true, offline: true, checkedAt: null });
settingsUpdate("broken-git", { supported: false, problem: "dubious ownership" });
settingsUpdate("available", { available: true, latest: "1.3060.0" });
const voice = { state: "installed", removed: false, version: "1.8.3", model: "large-v3-turbo", installedAt: null, available: true, target: "win32-x64", job: null, device: null };
const voiceScene = (id, fields) => settings(`voice-${id}`, ".voice-card", { "GET /api/voice": { ...voice, ...fields } });
voiceScene("none", { state: "none" });
voiceScene("removed", { state: "none", removed: true });
voiceScene("broken", { state: "broken" });
voiceScene("unavailable", { state: "none", available: false, target: "linux-arm" });
for (const at of ["seed", "engine", "model", "check", "gpu", "gpu_check"]) voiceScene(`step-${at}`, { state: at.startsWith("gpu") ? "installed" : "none", job: { running: true, auto: true, step: at, done: 40, total: 100, error: null } });
settings("voice-failed", ".voice-card", { "GET /api/voice": withValue({ ...voice, state: "none" }, (d, v) => ({ ...v, job: { running: false, auto: true, step: "failed", done: 0, total: 0, error: t("voice.error.download_failed", { error: "ETIMEDOUT" }) } })) });
voiceScene("done", { job: { running: false, auto: false, step: "done", done: 1, total: 1, error: null } });
const device = { uses: "gpu", backend: "vulkan", build: "vulkan", device: "NVIDIA GeForce RTX 4070", threads: 8, reason: null, error: null, last: null, cuda: null };
voiceScene("gpu", { device });
voiceScene("gpu-apple", { device: { ...device, backend: "metal", device: "Apple M3" } });
voiceScene("cuda-offer", { device: { ...device, cuda: { offer: true, on: false, bytes: 660e6 } } });
voiceScene("cuda-on", { device: { ...device, backend: "cuda", build: "cuda", cuda: { on: true, bytes: 660e6 } } });
voiceScene("cuda-failed", { device: { ...device, cuda: { on: true, failed: "no device", bytes: 660e6 }, last: { kind: "cpu", reason: "busy" } } });
for (const reason of ["no_build", "no_gpu", "no_device", "pending", "failed", "probe_failed", "install_failed", "download_failed", "busy", "vram"]) voiceScene(`cpu-${reason}`, { device: { ...device, uses: "cpu", reason, error: "no device", last: reason === "failed" ? { fellBack: true } : null } });

const GiB = 1024 ** 3;
const localScene = (id, fields, rest = {}) => settings(`local-${id}`, '[data-card="local-models"]', { "GET /api/local-models": withValue(fields, (d, v) => {
  const main = d.models.find((m) => m.role === "default"), small = d.models.find((m) => m.role === "use_anyway");
  const on = v.on ?? true;
  const offers = d.models.map((m) => ({ id: m.id, role: m.role, backend: "vulkan", fits: true, memoryBytes: 7 * 1024 ** 3, budgetBytes: 14 * 1024 ** 3 }));
  d.platform = v.platform ?? "win32";
  d.hardware = { ramBytes: 32 * 1024 ** 3, cpu: "CPU", gpu: { name: "NVIDIA GeForce RTX 4070", vendor: "nvidia", vramBytes: 12 * 1024 ** 3, unifiedMemory: false } };
  d.disk = { freeBytes: 200 * 1024 ** 3 };
  d.recommendation = { available: true, reason: null, target: "win32-x64", backends: ["vulkan", "cpu"], device: null, recommended: { model: main.id, backend: "vulkan" }, models: offers, advice: [], acceleration: null };
  const withModel = v.installed ?? false;
  d.installed = { engines: [], models: d.models.map((m) => ({ id: m.id, file: m.file, state: withModel && m === main ? "installed" : v.partial && m === main ? "partial" : "none", bytes: 0, size: m.size })),
    config: withModel ? { enabled: on, engine: "x", model: main.file, external: null } : v.external ? { enabled: on, engine: "x", model: null, external: { source: "ollama", name: "gemma3:12b", size: 8 * 1024 ** 3, catalogId: null, state: "present", ...v.external } } : null };
  d.server = { enabled: on, configError: null, running: true, status: { state: "ready", memory: { rssMb: 5400 } }, ...v.server };
  d.agents = v.agents ?? 1;
  if (v.hardware === "weak") { d.hardware = { ramBytes: 8 * 1024 ** 3, cpu: "CPU", gpu: null }; d.recommendation.recommended = null; d.recommendation.models = offers.map((o) => ({ ...o, backend: "cpu", fits: o.id === small.id, budgetBytes: 4 * 1024 ** 3 })); }
  if (v.hardware === "apple") { d.platform = "darwin"; d.hardware.gpu = { name: "Apple M3", vendor: "apple", vramBytes: null, unifiedMemory: true }; }
  if (v.hardware === "none") d.recommendation = { available: false, reason: v.reason, target: "linux-arm", models: [] };
  if (v.lowDisk) d.disk.freeBytes = 2 * 1024 ** 3;
  d.acceleration = v.acceleration ?? null;
  if (v.job) { d.job = { model: main.id, done: 2 * 1024 ** 3, total: 5 * 1024 ** 3, speed: 12e6, eta: 260, error: null, result: null, ...v.job, error: v.job.errorKey ? t(v.job.errorKey, { error: "ETIMEDOUT" }) : null }; if (v.job.dropped) d.job.result = { accelerationDropped: { text: t("models.install.error.acceleration_needs_gpu") } }; }
  d.external = v.found ? [{ id: "a", source: "ollama", name: "gemma3:12b", size: 8 * 1024 ** 3, catalogId: null, verified: false, inUse: false, info: { architecture: "gemma3", title: "Gemma 3", sizeLabel: "12B", quant: "Q4_K_M" } },
    { id: "b", source: "lmstudio", name: "Qwen3.5-9B", size: main.size, catalogId: main.id, verified: true, verifiedBy: "liver", inUse: true, info: null }, { id: "c", source: "ollama", name: "qwen3.5:9b", size: main.size, catalogId: main.id, verified: false, inUse: false, info: null }] : [];
  return d;
}) }, rest);
localScene("offer", {});
localScene("offer-linux", { platform: "linux" });
localScene("offer-apple", { hardware: "apple" });
localScene("offer-partial", { partial: true });
localScene("offer-low-disk", { lowDisk: true });
localScene("weak", { hardware: "weak" });
localScene("unsupported", { hardware: "none", reason: "no_build" });
localScene("found", { found: true });
for (const at of ["engine", "model", "check", "config"]) localScene(`job-${at}`, { job: { running: true, step: at } });
localScene("job-failed", { job: { running: false, step: "failed", errorKey: "models.install.error.download_failed" } });
localScene("job-cancelled", { job: { running: false, step: "cancelled" } });
localScene("job-accel", { installed: true, job: { running: true, kind: "acceleration", model: null, step: "acceleration" } });
localScene("job-accel-failed", { installed: true, job: { running: false, kind: "acceleration", step: "failed", errorKey: "models.install.error.download_failed" } });
localScene("job-accel-dropped", { installed: true, job: { running: false, step: "done", dropped: true } });
localScene("off", { installed: true, on: false });
for (const at of ["starting", "loading", "ready", "sleeping"]) localScene(`server-${at}`, { installed: true, server: { status: { state: at, memory: at === "ready" ? { rssMb: 5400 } : null } } });
for (const kind of ["out_of_memory", "engine_missing", "model_missing", "other"]) localScene(`server-error-${kind}`, { installed: true, server: { status: { state: "failed", lastError: { kind } } } });
const accel = { cuda: "13.3", state: "none", downloadBytes: 0.6 * GiB, diskBytes: 1.5 * GiB, installedBytes: 0, reason: null };
localScene("accel-offer", { installed: true, acceleration: accel });
localScene("accel-on", { installed: true, acceleration: { ...accel, state: "active", downloadBytes: 0, installedBytes: 1.2 * GiB } });
localScene("accel-fallback", { installed: true, acceleration: { ...accel, state: "active", downloadBytes: 0, installedBytes: 1.2 * GiB }, server: { status: { state: "ready", fallback: true, memory: { rssMb: 5400 } } } });
localScene("accel-idle", { installed: true, acceleration: { ...accel, state: "idle", downloadBytes: 0, installedBytes: 1.2 * GiB } });
for (const reason of ["driver_unknown", "driver_too_old", "gpu_too_old", "glibc_too_old"]) localScene(`accel-${reason}`, { installed: true, acceleration: { ...accel, cuda: null, state: "unavailable", reason } });
for (const at of ["present", "missing", "changed"]) localScene(`external-${at}`, { external: { state: at } });
settings("local-error", '[data-card="local-models"]', { "GET /api/local-models": () => ({ $status: 500, error: t("common.error_status", { status: 500 }) }) });

const cloud = { keySaved: true, enabled: true, consentOutdated: false, running: true, dailyCapUsd: 1, agents: 1, status: { ready: true, check: { ok: true, available: true, balances: [{ total: "4.20", currency: "USD" }] }, spend: { usd: 0.034, requests: 18 }, lastError: null } };
const cloudScene = (id, fields) => settings(`deepseek-${id}`, '[data-card="deepseek"]', { "GET /api/deepseek": withValue({ ...cloud, ...fields }, (d, v) => ({ ...d, ...v })) });
cloudScene("no-key", { keySaved: false, enabled: false, status: null, agents: 0 });
cloudScene("key", { enabled: false, status: null });
cloudScene("consent-outdated", { enabled: false, consentOutdated: true, status: null });
cloudScene("on", {});
cloudScene("empty-balance", { status: { ...cloud.status, check: { ok: true, available: false, balances: [] } } });
cloudScene("starting", { running: false, status: null });
for (const kind of ["key", "balance", "rate", "busy", "server", "request", "unreachable", "cap", "timeout", "no_key", "consent"]) cloudScene(`error-${kind}`, { status: { ready: false, check: { ok: false, kind }, spend: { usd: 0, requests: 0, unreadable: kind === "key" }, lastError: { kind: `cloud_${kind}` } } });
settings("deepseek-failed", '[data-card="deepseek"]', { "GET /api/deepseek": () => ({ $status: 500, error: t("common.error_status", { status: 500 }) }) });

for (const reason of ["not-started", "starting", "moving"]) settings(`service-${reason}`, '[data-card="service"]', { "GET /api/status": withValue(reason, (d, why, W) => W.down(d, why)) });
settings("service-console", '[data-card="service"]', { "GET /api/status": (d) => { d.supervisor.mode = "console"; return d; } });
settings("sleep-off", '[data-card="sleep"]', { "GET /api/status": (d) => ({ ...d, sleepEnabled: false }) });
const shadow = { state: "running", passes: 86000, missed: 0, trusted: true, part: { passMs: 3, memoryMb: 48 }, faults: [], differences: [] };
const shadowScene = (id, fields) => settings(`diagnostics-${id}`, '[data-card="diagnostics"]', { "GET /api/diagnostics": withValue({ ...shadow, ...fields }, (d, v, W) => ({ shadow: { ...v, since: W.ago(2000), writtenAt: W.ago(1), faults: v.faults.map((f) => ({ ...f, lastAt: W.ago(60) })), differences: v.differences.map((x) => ({ ...x, lastAt: W.ago(30) })) } })) }, { act: openAll });
shadowScene("same", {});
shadowScene("differs", { differences: [{ kind: "state", count: 3, open: 1, agent: "shop-support", supervisor: "idle", part: "working" }] });
shadowScene("faulty", { missed: 4000, trusted: false, faults: [{ reason: "timeout", count: 4 }] });
for (const at of ["paused", "stopped", "off", "stale"]) shadowScene(at, { state: at });
scene("language-dialog", { hash: "/settings", act: () => { chooseLanguage(); } });
scene("notices-dialog", { hash: "/settings", act: () => openNotices() });

// --- Вход и ошибки страницы -----------------------------------------------------------------------------
scene("first-language", { api: { "GET /api/i18n": (d) => ({ ...d, language: null }) }, ready: () => Boolean(document.querySelector(".welcome")) });
scene("page-lost", { act: () => { $view.replaceChildren(); document.getElementById("page-lost").hidden = false; } });
scene("page-error", { api: { "GET /api/disk": () => ({ $status: 500, error: t("common.error_status", { status: 500 }) }) }, hash: "/disk" });
scene("start-error", { api: { "GET /api/state": () => ({ $status: 500, error: t("common.error_status", { status: 500 }) }) }, ready: () => Boolean(document.querySelector(".start-error")) });
scene("start-error-no-words", { api: { "GET /api/i18n": { $status: 500, error: "500" } }, ready: () => Boolean(document.querySelector(".start-error")), expected: /status of 500/ });
scene("signin", { signedOut: true, hash: "", expected: /status of 401/ });

export const SCENES = scenes;
