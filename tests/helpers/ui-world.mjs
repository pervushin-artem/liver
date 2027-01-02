// Выдуманная панель для осмотра страниц (ui-walk.mjs): настоящий сервер на временных
// данных — по агенту на каждый движок и секретарь, таймеры, история, второй фактор. Состояния, которых
// на данных не добиться (сбой службы, установка модели, новая версия), подставляет сцена — ответом
// сервера в самой странице (walkPrelude). Названия — на языке прохода; токены и id — ненастоящие.

import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { recordEvent } from "../../console-core/agent-history.mjs";
import { codexTokenPath } from "../../console-core/codex-token.mjs";
import { engineOfAgent } from "../../console-core/engines.mjs";
import { beginEnrollment, confirmEnrollment, snapshotAll } from "../../console-core/guard.mjs";
import { writeLanguage } from "../../console-core/i18n.mjs";
import { daemonFile } from "../../console-core/timers-base.mjs";
import { addTimer, claimDaemon, historyFile, timersDir, timersFile } from "../../console-core/timers.mjs";
import { base32Decode, totp } from "../../console-core/totp.mjs";
import { launchAuthorization } from "../../web-panel/auth.mjs";
import { startServer } from "../../web-panel/server.mjs";
import { cleanEnv, cleanPanelOptions } from "./clean-machine.mjs";
import { removeTestDir } from "./cleanup.mjs";

const OWNER = "100000001";
const GUEST = "100000002";
const SECRET = "ui-walk-only-secret-0123456789";
const GB = 1024 ** 3;
const token = (n) => `12345678${n}:AAFakeTokenForTheUiWalkOnly_0000000000`;
const ago = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();

const NAMES = {
  en: {
    shop: "Online shop", trips: "Trips", support: "Support", content: "Content", images: "Images", planner: "Trip planner", prices: "Price watcher", notes: "Notes at home", you: "you",
    guest: "Anna", group: "Shop team", role: "Answers customers and keeps the order list", prompt: "You answer customers of the shop.",
    timers: ["Overnight questions from customers", "New orders", "Evening report", "Check prices and stock", "Weather today"],
  },
  ru: {
    shop: "Интернет-магазин", trips: "Путешествия", support: "Поддержка", content: "Контент", images: "Картинки", planner: "Поездки", prices: "Цены у соседей", notes: "Домашние заметки", you: "вы",
    guest: "Анна", group: "Команда магазина", role: "Отвечает покупателям и ведёт список заказов", prompt: "Ты отвечаешь покупателям магазина.",
    timers: ["Вопросы покупателей за ночь", "Новые заказы", "Итоги дня", "Проверить цены", "Погода на день"],
  },
};

const AGENTS = [
  { id: "shop-support", engine: "claude", project: "shop", name: "support", defaultModel: "claude-sonnet-5-6", state: "working", minutes: 1 },
  { id: "shop-content", engine: "claude", project: "shop", name: "content", defaultModel: "claude-opus-5-6", browser: true, state: "idle", minutes: 6 },
  { id: "shop-images", engine: "codex", project: "shop", name: "images", defaultModel: "", state: "sleeping", minutes: 95 },
  { id: "shop-prices", engine: "deepseek", project: "shop", name: "prices", state: "idle", minutes: 30 },
  { id: "trips-planner", engine: "claude", project: "trips", name: "planner", defaultModel: "claude-sonnet-5-6", chatRouting: { mode: "per-chat" }, state: "idle", minutes: 12 },
  { id: "trips-notes", engine: "local", project: "trips", name: "notes", state: "idle", minutes: 50 },
];
const SECRETARY = { key: "secretary:desk", kind: "secretary", name: "desk", state: "online" };

/** Поднять панель. Ответ: { port, language(lang), login(), close() }. */
export async function uiWorld() {
  const home = mkdtempSync(join(tmpdir(), "ac-ui-walk-"));
  const env = cleanEnv(home);
  let names = NAMES.en;
  const stateDir = (a) => join(env[engineOfAgent(a).channelsEnv], a.id);

  function writeConfig() {
    mkdirSync(env.AGENT_CONSOLE_HOME, { recursive: true });
    writeFileSync(join(env.AGENT_CONSOLE_HOME, "config.json"), JSON.stringify({
      version: 1, panelTitle: "Liver",
      projects: ["shop", "trips"].map((id) => ({ id, name: names[id], workDir: join(home, "work", id), isolated: id === "trips" })),
      agents: AGENTS.map(({ name, state, minutes, ...a }) => ({ ...a, purpose: names[name], role: name === "support" ? names.role : "" })),
    }));
  }
  function writeAgents() {
    for (const id of ["shop", "trips"]) mkdirSync(join(home, "work", id), { recursive: true });
    AGENTS.forEach((a, i) => {
      const dir = stateDir(a);
      mkdirSync(dir, { recursive: true });
      const groups = a.name === "planner" ? { "-1001000000001": { requireMention: true, allowFrom: [OWNER] } } : {};
      writeFileSync(join(dir, "access.json"), JSON.stringify({ dmPolicy: "allowlist", allowFrom: a.name === "support" ? [OWNER, GUEST] : [OWNER], groups }));
      if (engineOfAgent(a).tokenStore === "env-file") { writeFileSync(join(dir, ".env"), `TELEGRAM_BOT_TOKEN=${token(i)}\n`); return; }
      // Панель смотрит только, что файл есть и похож на шифр; расшифровывать его здесь некому.
      const path = codexTokenPath(dir, { env });
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      writeFileSync(path, path.endsWith(".dpapi") ? "0123456789abcdef0123456789abcdef" : token(i), { mode: 0o600 });
    });
  }
  /** Служба «работает»: свежий снимок, номер живого процесса — этого. */
  function writeStatus() {
    mkdirSync(join(env.AGENT_CONSOLE_HOME, "runtime"), { recursive: true });
    const common = { sinceApprox: false, disabled: false, outsideTab: false };
    writeFileSync(join(env.AGENT_CONSOLE_HOME, "runtime", "status.json"), JSON.stringify({
      version: 1, supervisor: { pid: process.pid, mode: "headless", startedAt: ago(240) }, writtenAt: new Date().toISOString(), sleepEnabled: true, notice: null,
      agents: [...AGENTS.map((a, i) => ({
        ...common, key: `${a.engine}:${a.id}`, kind: a.engine, name: a.id, role: names[a.name], model: a.defaultModel ?? "", project: a.project, state: a.state, label: a.state,
        since: ago(a.minutes), lastActivity: ago(a.minutes), pid: a.state === "sleeping" ? null : 4000 + i, memoryMb: a.state === "sleeping" ? 0 : 420,
        chats: a.chatRouting ? [
          { key: `dm-${OWNER}`, label: names.you, profile: "full", state: "idle", queue: 0, lastActivity: ago(12) },
          { key: "grp-1001000000001", label: names.group, profile: "restricted", state: "sleeping", queue: 0, lastActivity: ago(300) },
        ] : null,
      })), { ...common, ...SECRETARY, role: "", model: "claude-haiku-5-5", project: null, label: SECRETARY.state, since: ago(200), lastActivity: ago(20), pid: 4100, memoryMb: 90, chats: null }],
    }));
  }
  function writeTimers() {
    rmSync(timersFile(env), { force: true });
    rmSync(timersDir(env), { recursive: true, force: true });
    claimDaemon(env);
    const plan = [["shop-support", 9], ["shop-support", 12], ["shop-content", 20], ["shop-prices", 18], ["trips-planner", 8]];
    plan.forEach(([agent, hour], i) => {
      const timer = addTimer({ agent, title: names.timers[i], prompt: `${names.timers[i]}.`, schedule: { kind: "cron", expression: `0 ${hour} * * *`, timeZone: process.env.TZ || "UTC" } }, { env, caller: { kind: "operator" } });
      const due = new Date(new Date().setHours(hour, 0, 0, 0));
      if (due > Date.now()) return;
      const file = historyFile(agent, env);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, `${JSON.stringify({ timerId: timer.id, title: timer.title, status: "delivered", at: due.toISOString(), scheduledFor: due.toISOString(), eventId: `${timer.id}-${hour}`, detail: "" })}\n`, { flag: "a" });
    });
  }
  function enroll() {
    const now = Date.now();
    const key = base32Decode(beginEnrollment(env, { ownerUserId: OWNER, now }).secret);
    confirmEnrollment(env, totp(key, now / 1000 - 30), now);
    snapshotAll({ env, code: totp(key, now / 1000), now });
  }
  function writeHistory() {
    for (const a of AGENTS) {
      recordEvent(a.id, "created", { engine: a.engine }, { env, now: new Date(Date.now() - 50 * 3600_000) });
      recordEvent(a.id, "state", { state: "sleeping", from: "running" }, { env, now: new Date(Date.now() - 26 * 3600_000) });
      recordEvent(a.id, "state", { state: "running", from: "sleeping" }, { env, now: new Date(Date.now() - 20 * 3600_000) });
      recordEvent(a.id, "state", { state: "limit", from: "running", engine: a.engine, until: new Date(Date.now() - 3600_000).toISOString() }, { env, now: new Date(Date.now() - 5 * 3600_000) });
      recordEvent(a.id, "action", { action: "restart", ok: true }, { env, now: new Date(Date.now() - 2 * 3600_000) });
      recordEvent(a.id, "settings", { fields: ["purpose", "role"] }, { env, now: new Date(Date.now() - 3600_000) });
    }
  }

  writeConfig();
  writeAgents();
  writeStatus();
  enroll();
  writeHistory();
  const awake = AGENTS.flatMap((a, i) => (a.state === "sleeping" ? [] : [{ pid: 4000 + i, ppid: 1, created: null, name: "agent", bytes: (0.5 + i * 0.05) * GB }]));
  const memory = {
    machine: () => ({ totalBytes: 16 * GB, freeBytes: 9.5 * GB }),
    snapshots: { take: async () => ({ metric: "rss", costMs: 1, rows: awake, measure: (pids) => new Map(pids.flatMap((pid) => { const row = awake.find((p) => p.pid === pid); return row ? [[pid, { bytes: row.bytes, command: "agent" }]] : []; })) }), close() {} },
  };
  const { server, port } = await startServer({
    env, port: 0, secret: SECRET, ...cleanPanelOptions(), startSupervisor: async () => {}, codeChanged: () => false, memory,
    accounts: { status: async () => ({ claude: { installed: true, connected: true, plan: "max" }, codex: { installed: true, connected: true, plan: "plus" } }) },
  });
  // Служба и планировщик таймеров «живы», пока отмечаются.
  const pulse = setInterval(() => { writeStatus(); const now = new Date(); utimesSync(daemonFile(env), now, now); }, 5000);
  const base = `http://127.0.0.1:${port}/`;
  return {
    base,
    language(lang) { names = NAMES[lang]; writeLanguage(env, lang); writeConfig(); writeStatus(); writeTimers(); },
    /** Одноразовая ссылка входа. */
    async login() {
      const issued = await fetch(`${base}api/launch-code`, { method: "POST", headers: { Authorization: launchAuthorization(SECRET).header } });
      return (await issued.json()).url;
    },
    async close() {
      clearInterval(pulse);
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      removeTestDir(home);
    },
  };
}

/**
 * Код для страницы до её собственного: ответы сервера, подменённые сценой, и хранилище окна. api —
 * { "GET /api/путь": ответ | (ответ сервера, тело, W) => ответ }; «*» в пути — любая часть. Ответ с
 * $status — отказ с этим кодом, { $stream: [...] } — поток строк JSON, alone(функция) — сервер не спрашивают. Запрос, который что-то меняет, до
 * сервера без подмены не доходит: сцены идут рядом и не должны мешать друг другу.
 */
export function walkPrelude({ lang, api = {}, seed = {} }) {
  const source = (value) => (typeof value === "function" || value?.isSource ? value.toString() : JSON.stringify(value));
  const rules = Object.entries(api).map(([route, answer]) => `[${JSON.stringify(route)}, ${source(answer)}]`).join(",\n");
  return `(${installWalk.toString()})(${JSON.stringify({ lang, seed })}, [${rules}]);`;
}

/* global window, location, localStorage, Response, ReadableStream, TextEncoder */

/** Исполняется в странице. W — чем сцены собирают ответы. */
function installWalk({ lang, seed }, rules) {
  if (!location.protocol.startsWith("http")) return;
  localStorage.clear();
  for (const [key, value] of Object.entries(seed)) localStorage.setItem(key, value);
  window.confirm = () => true;
  const ASLEEP = ["sleeping", "sleep-probe-failed", "reserve", "closed", "disabled", "need-token", "crashed", "crash-loop", "access-blocked", "isolation-blocked", "queued"];
  const W = {
    ru: lang === "ru",
    /** Слова сцены на языке прохода. */
    say: (ru, en) => (lang === "ru" ? ru : en),
    ago: (minutes) => new Date(Date.now() - minutes * 60_000).toISOString(),
    agent: (d, id) => d.agents.find((a) => a.key.split(":")[1] === id),
    /** Состояние агента в ответе /api/status: подпись — из каталога состояний. */
    state(d, id, code, fields = {}) {
      const entry = W.agent(d, id);
      entry.state = code;
      entry.label = d.states.find((s) => s.code === code).label;
      entry.pid = ASLEEP.includes(code) ? null : 4000;
      return Object.assign(entry, fields);
    },
    down(d, reason) { d.supervisor = { ...d.supervisor, running: false, reason, starting: reason === "starting", moving: reason === "moving", message: window.__uiWalk.t(`server.supervisor.${reason}`) }; return d; },
  };
  const matches = (rule, path) => rule.split("*").map((part) => part.replace(/[.?+^$()|[\]\\]/g, "\\$&")).join("[^/]+");
  /** Агентов здесь не запускают, и таймеры считали бы их выключенными: спит один, остальные работают. */
  const awake = (d) => { for (const timer of d.timers ?? []) Object.assign(timer, { agentRunning: timer.agent !== "shop-images", agentAsleep: timer.agent === "shop-images" }); if (d.listener) d.listener.alive = true; return d; };
  const walk = { pending: 0, last: performance.now(), W, t: (key) => key };
  window.__uiWalk = walk;
  const real = window.fetch.bind(window);
  const json = (data) => new Response(JSON.stringify(data), { status: data?.$status ?? 200, headers: { "Content-Type": "application/json" } });
  window.fetch = async (input, init = {}) => {
    const path = new URL(String(input?.url ?? input), location.href).pathname;
    const method = init.method ?? "GET";
    const rule = rules.find(([route]) => route.startsWith(`${method} `) && new RegExp(`^${matches(route.slice(method.length + 1), path)}$`).test(path));
    if (/\/stream$/.test(path)) {
      const lines = rule?.[1]?.$stream;
      if (!lines) return json({ $status: 404, error: "" });
      return new Response(new ReadableStream({ start(out) { out.enqueue(new TextEncoder().encode(lines.map((line) => `${JSON.stringify(line)}\n`).join(""))); } }));
    }
    walk.pending += 1;
    try {
      if (rule && (method !== "GET" || typeof rule[1] !== "function" || rule[1].alone)) return json(typeof rule[1] === "function" ? rule[1](null, init.body ? JSON.parse(init.body) : {}, W) : rule[1]);
      if (method !== "GET" && !/^\/(?:login|api\/(?:timers\/preview|prompt-template|validate-id))$/.test(path)) return json({});
      const response = await real(input, init);
      if (path === "/api/i18n" && response.ok) {
        const d = await response.clone().json();
        walk.t = (key) => d.messages[key] ?? key;
      }
      if (!response.ok || !(rule || path === "/api/timers")) return response;
      const data = path === "/api/timers" ? awake(await response.json()) : await response.json();
      return json(rule ? rule[1](data, {}, W) : data);
    } finally { walk.pending -= 1; walk.last = performance.now(); }
  };
  walk.quiet = () => walk.pending === 0 && performance.now() - walk.last > 120;
}
