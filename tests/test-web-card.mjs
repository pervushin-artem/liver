// Карточка агента на обзоре в настоящем окне программы Liver (Electron без показа на экране):
// действия чата «сессии на чат» в «Переписке» и телефонная раскладка (лист и вкладка «Работа»).
// Панель — настоящий сервер на временных данных; служба подменена свежим снимком
// runtime/status.json (pid — этот процесс), чаты агента — статусом его роутера. Запрос действия
// страница шлёт в подменённый fetch (ответ задан в тесте): видно, что карточка и страница агента
// шлют одно и то же. Аккаунты подставные: проверка не зависит от входа на машине.
//
// Нужен Electron из desktop/node_modules (npm ci в desktop); его нет — тест пропускается.
// LIVER_E2E_CD_SHOTS=<папка> — снимки окна туда (cd-<состояние>-<номер>.png).

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { launchAuthorization } from "../web-panel/auth.mjs";
import { startServer } from "../web-panel/server.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const ELECTRON = join(ROOT, "desktop", "node_modules", "electron", "dist", process.platform === "win32" ? "electron.exe" : process.platform === "darwin" ? "Electron.app/Contents/MacOS/Electron" : "electron");
const HARNESS = join(ROOT, "tests", "fixtures", "desktop-e2e.cjs");
const skip = !existsSync(ELECTRON) ? "нет Electron (npm ci в desktop)"
  : process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY ? "нет экрана (Linux без DISPLAY)" : false;
const SHOTS = process.env.LIVER_E2E_CD_SHOTS || "";
const TOKEN = "123456789:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
// Чаты агента: личка владельца работает, группа остановлена сторожем петли.
const CHATS = [{ key: "dm-42", state: "idle", owner: true }, { key: "grp-5", label: "Походы", state: "loop-paused" }];

async function prepareAgent(env, engine = "claude") {
  const { addProject, emptyConfig, loadConfig, saveConfig } = await import("../console-core/config.mjs");
  const { createAgent } = await import("../console-core/provision.mjs");
  const { configPath, stateDirOf } = await import("../console-core/paths.mjs");
  const path = configPath(env);
  saveConfig(addProject(emptyConfig(), { id: "home", name: "Дом", workDir: join(env.AGENT_CONSOLE_HOME, "..", "home") }), path);
  createAgent({ id: "planner", engine, project: "home", purpose: "Планировщик", token: TOKEN, allowedUsers: ["42"], prompt: "роль" }, { env, path, writeToken: () => {} });
  const config = loadConfig(path);
  const agent = config.agents.find((a) => a.id === "planner");
  agent.chatRouting = { mode: "per-chat", unaddressed: "all" };
  saveConfig(config, path);
  // Статус чатов — по пути движка: у моста Codex — в state\ каталога агента.
  const { routerStatusPath } = await import("../console-core/engines.mjs");
  const router = dirname(routerStatusPath(stateDirOf(agent, env), engine));
  mkdirSync(router, { recursive: true });
  writeFileSync(join(router, "status.json"), JSON.stringify({ chats: CHATS.map((c) => ({ ...c, lastActivity: new Date().toISOString() })) }));
}

/** Служба «работает»: свежий снимок с агентом и его чатами (как пишет супервизор). */
function writeService(env, engine = "claude") {
  const now = new Date().toISOString();
  mkdirSync(join(env.AGENT_CONSOLE_HOME, "runtime"), { recursive: true });
  writeFileSync(join(env.AGENT_CONSOLE_HOME, "runtime", "status.json"), JSON.stringify({
    version: 1, supervisor: { pid: process.pid, mode: "headless", startedAt: now }, writtenAt: now,
    agents: [{ key: `${engine}:planner`, kind: engine, name: "Планировщик", state: "idle", label: "простаивает", since: now, lastActivity: now,
      chats: CHATS.map((c) => ({ key: c.key, label: c.label ?? "", profile: c.owner ? "full" : "restricted", state: c.state, queue: 0, lastActivity: now })) }],
  }));
}

const fakeAccounts = () => ({ status: async () => ({ claude: { installed: true, connected: true, plan: "max" }, codex: { installed: true, connected: true, plan: "plus" } }) });

async function inApp(routes, { afterRoute, width, height, shot, waitMs = 2500, engine = "claude" } = {}) {
  const home = mkdtempSync(join(tmpdir(), "ac-cd-"));
  const env = { ...process.env, AGENT_CONSOLE_HOME: join(home, "panel"), AGENT_CONSOLE_CLAUDE_CHANNELS: join(home, "claude"), AGENT_CONSOLE_CODEX_CHANNELS: join(home, "codex"), AGENT_CONSOLE_SECRETARY_HOME: join(home, "secretary") };
  mkdirSync(env.AGENT_CONSOLE_HOME, { recursive: true });
  writeFileSync(join(env.AGENT_CONSOLE_HOME, "settings.json"), JSON.stringify({ language: "ru", consoles: "liver" }));
  await prepareAgent(env, engine);
  writeService(env, engine);
  const service = setInterval(() => writeService(env, engine), 5000);
  const secret = "cd-e2e-secret-0123456789abcdef";
  const server = await startServer({ env, port: 0, secret, startSupervisor: async () => {}, accounts: fakeAccounts() });
  try {
    const response = await fetch(`http://127.0.0.1:${server.port}/api/launch-code`, { method: "POST", headers: { Authorization: launchAuthorization(secret).header } });
    const { url } = await response.json();
    const jobFile = join(home, "job.json"), reportFile = join(home, "report.json");
    const capture = SHOTS && shot ? join(SHOTS, `cd-${shot}-{i}.png`) : undefined;
    if (capture) mkdirSync(SHOTS, { recursive: true });
    writeFileSync(jobFile, JSON.stringify({ url, routes, waitMs, afterRoute, capture, width, height }));
    await promisify(execFile)(ELECTRON, [HARNESS, jobFile, reportFile], { timeout: 150_000 });
    const { pages } = JSON.parse(readFileSync(reportFile, "utf8"));
    assert.deepEqual(pages.map((p) => p.route), routes, "открылись все страницы");
    return pages;
  } finally {
    clearInterval(service);
    server.server.closeAllConnections?.();
    await new Promise((resolve) => server.server.close(resolve));
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
  }
}
const problems = (pages) => pages.filter((p) => p.errors.length).map((p) => `${p.route}: ${p.errors.join(" | ")}`);

// Помощники страницы. POST /api/actions отвечает тест (сразу «готово»), запросы — в window.__sent,
// вопросы confirm — в window.__asked. Окно одно на все маршруты: window.* переживает смену адреса.
const PAGE_HELPERS = `
  const pause = (ms) => new Promise((r) => setTimeout(r, ms));
  const fail = (what) => window.__e2e.push(what);
  const until = async (check, ms = 10000) => { const end = Date.now() + ms; while (Date.now() < end) { if (check()) return true; await pause(120); } return false; };
  const ac = () => document.getElementById("agent-card");
  const acts = () => ac()?.querySelector('[data-sec="chat-actions"]');
  const buttons = (root) => [...(root?.querySelectorAll("[data-action]") ?? [])].map((b) => b.dataset.action + "=" + b.textContent.trim());
  if (!window.__sent) {
    window.__sent = [];
    window.__asked = [];
    window.confirm = (text) => { window.__asked.push(String(text)); return true; };
    const realFetch = window.fetch.bind(window);
    window.fetch = async (url, init = {}) => {
      if (String(url).endsWith("/api/actions") && (init.method ?? "GET") === "POST") {
        window.__sent.push(JSON.parse(init.body));
        return new Response(JSON.stringify({ id: "x", done: true, ok: true, message: "ok" }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return realFetch(url, init);
    };
  }
  const noOverflow = (where) => {
    const doc = document.documentElement;
    if (doc.scrollWidth > window.innerWidth + 1) fail(where + ": страница шире окна " + doc.scrollWidth + " > " + window.innerWidth);
    for (const el of document.querySelectorAll("#agent-card *")) {
      const r = el.getBoundingClientRect();
      if (r.width && r.right > window.innerWidth + 1 && !el.closest(".ac-tabs, .chatview-side, .xterm")) { fail(where + ": вылезает " + el.tagName + "." + el.className + " " + Math.round(r.right) + " > " + window.innerWidth); break; }
    }
    const shown = ac()?.innerText ?? "";
    if (/\\bnull\\b|undefined|NaN|\\b(card|drawer|chat)\\.[a-z_]+/.test(shown)) fail(where + ": сырой текст: " + shown.replace(/\\s+/g, " ").slice(0, 300));
  };
`;

// Claude и движок под мостом Codex: у обоих «сессия на чат» и одна и та же «Переписка».
for (const engine of ["claude", "codex"]) test(`«Переписка» карточки у «сессии на чат» (${engine}): действия показанного чата — те же кнопки и запросы, что на странице агента`, { skip, timeout: 150_000 }, async () => {
  const afterRoute = `(async () => {${PAGE_HELPERS}
    if (location.hash.startsWith("#/agent/")) {
      // Страница агента: те же кнопки у того же чата и тот же запрос.
      const item = await until(() => [...document.querySelectorAll(".chat-item")].find((x) => /Походы/.test(x.innerText)));
      const row = [...document.querySelectorAll(".chat-item")].find((x) => /Походы/.test(x.innerText));
      if (!item || !row) { fail("на странице агента нет чата «Походы»"); return; }
      const page = buttons(row);
      if (JSON.stringify(page) !== JSON.stringify(window.__card)) fail("кнопки карточки и страницы разные: " + JSON.stringify({ card: window.__card, page }));
      const before = window.__sent.length;
      row.querySelector('[data-action="chat-resume-loop"]').click();
      if (!await until(() => window.__sent.length > before)) { fail("страница не отправила действие"); return; }
      if (JSON.stringify(window.__sent.at(-1)) !== JSON.stringify(window.__sent[0])) fail("запросы разные: " + JSON.stringify(window.__sent));
      return;
    }
    if (!await until(() => ac() && !ac().hidden)) { fail("карточка не открылась"); return; }
    ac().querySelector('[data-tab="chat"]').click();
    if (!await until(() => acts() && !acts().hidden && acts().dataset.chat === "grp-5")) { fail("нет действий чата: " + (ac().innerText || "").slice(0, 300)); return; }
    window.__card = buttons(acts());
    const ids = window.__card.map((b) => b.split("=")[0]).join(",");
    if (ids !== "chat-resume-loop,chat-restart,chat-reset-context") fail("действия чата на паузе: " + ids);
    acts().querySelector('[data-action="chat-resume-loop"]').click();
    if (!await until(() => window.__sent.length === 1)) { fail("карточка не отправила действие"); return; }
    const sent = window.__sent[0];
    if (sent.action !== "chat-resume-loop" || sent.target !== "${engine}:planner" || sent.value !== "grp-5") fail("запрос: " + JSON.stringify(sent));
    // Сброс — с тем же вопросом, что на странице.
    acts().querySelector('[data-action="chat-reset-context"]').click();
    if (!await until(() => window.__sent.length === 2)) { fail("сброс не ушёл"); return; }
    if (!/Походы/.test(window.__asked[0] ?? "")) fail("вопрос перед сбросом: " + window.__asked[0]);
    if (window.__sent[1].action !== "chat-reset-context" || window.__sent[1].value !== "grp-5") fail("сброс: " + JSON.stringify(window.__sent[1]));
    window.__sent.splice(1);
    // Другой чат в «Переписке» — действия этого чата, выбор — в адресе.
    if (!await until(() => ac().querySelector('.chatview-chat[title="dm-42"]'))) { fail("нет лички в списке чатов"); return; }
    ac().querySelector('.chatview-chat[title="dm-42"]').click();
    if (!await until(() => acts()?.dataset.chat === "dm-42")) { fail("действия не пошли за чатом"); return; }
    const idle = buttons(acts()).map((b) => b.split("=")[0]).join(",");
    if (idle !== "chat-stop,chat-restart,chat-reset-context") fail("действия работающего чата: " + idle);
    if (!/chat=dm-42/.test(location.hash)) fail("выбор чата не в адресе: " + location.hash);
    // Снимок — на группе: видно кнопку «Продолжить».
    ac().querySelector('.chatview-chat[title="grp-5"]').click();
    await until(() => acts()?.dataset.chat === "grp-5");
    noOverflow("карточка");
  })()`;
  const pages = await inApp(["/?agent=planner&chat=grp-5", "/agent/planner"], { afterRoute, width: 1600, height: 900, shot: `chat-actions-${engine}`, engine });
  assert.deepEqual(problems(pages), [], "ошибки на странице");
});

test("телефон 390 px: карточка — лист, ящик — её последняя вкладка «Работа», полосы внизу нет, вбок не прокручивается", { skip, timeout: 150_000 }, async () => {
  const afterRoute = `(async () => {${PAGE_HELPERS}
    const dock = () => document.getElementById("term-dock");
    if (!await until(() => ac() && !ac().hidden && ac().querySelector('[data-tab]'))) { fail("карточка не открылась"); return; }
    const r = ac().getBoundingClientRect();
    // Видимая ширина без полосы прокрутки: на Windows CI она занимает 15 px, на телефоне — поверх.
    if (r.left > 1 || Math.abs(r.right - document.documentElement.clientWidth) > 1 || r.top > 1) fail("карточка — не лист во весь экран: " + JSON.stringify(r));
    const tabs = [...ac().querySelectorAll('[role="tab"]')];
    if (tabs.at(-1)?.dataset.tab !== "work" || tabs.at(-1).textContent !== "Работа") fail("последняя вкладка: " + tabs.map((x) => x.dataset.tab + "=" + x.textContent).join(","));
    if (!dock().closest("#ac-p-work")) fail("ящик не во вкладке «Работа»");
    if (dock().getBoundingClientRect().height > 0) fail("ящик виден поверх, пока вкладка не открыта");
    if (getComputedStyle(document.body).getPropertyValue("--term-dock").trim() !== "0px") fail("место под полосу внизу: " + getComputedStyle(document.body).getPropertyValue("--term-dock"));
    // «Переписка» на телефоне — те же действия чата.
    ac().querySelector('[data-tab="chat"]').click();
    if (!await until(() => acts() && !acts().hidden)) fail("на телефоне нет действий чата");
    noOverflow("Переписка 390");
    tabs.at(-1).click();
    if (!await until(() => !dock().hidden && dock().getBoundingClientRect().height > 100)) { fail("во вкладке «Работа» ящика не видно"); return; }
    const tab = ac().querySelector('[data-tab="work"]').getBoundingClientRect();
    if (tab.left < -1 || tab.right > document.documentElement.clientWidth + 1) fail("вкладка «Работа» не видна целиком: " + Math.round(tab.left) + "–" + Math.round(tab.right));
    const d = dock().getBoundingClientRect(), p = ac().querySelector("#ac-p-work").getBoundingClientRect();
    if (d.top < p.top - 1 || d.bottom > p.bottom + 1) fail("ящик не на месте вкладки: " + JSON.stringify({ d, p }));
    if (!dock().querySelector('[data-view="activity"]') || !dock().querySelector('[data-view="console"]')) fail("нет «Что происходит | Консоль»");
    if (dock().querySelector('[data-size], [data-act="toggle"]')) fail("во вкладке — высоты или «Свернуть»");
    noOverflow("Работа 390");
    // × закрывает лист: ящик возвращается на место, но полосы на обзоре телефона нет.
    ac().querySelector('[data-act="close"]').click();
    if (!await until(() => ac().hidden)) { fail("лист не закрылся"); return; }
    await pause(300);
    if (dock().closest("#agent-card")) fail("ящик остался в закрытой карточке");
    if (!dock().hidden) fail("на обзоре телефона видна полоса ящика");
    // «Журнал» строки на телефоне открывает лист сразу на «Работе».
    const log = document.querySelector('.agent-row[data-id="planner"] [data-act="log"]');
    if (!log) fail("в строке агента нет «Журнал»");
    else {
      log.click();
      if (!await until(() => !ac().hidden && ac().querySelector('[data-tab="work"][aria-selected="true"]'))) fail("«Журнал» не открыл «Работу»");
    }
    // Для снимка — снова лист на «Работе».
    if (ac().hidden) { window.LiverCard.showWork(); await until(() => !ac().hidden); }
    ac().querySelector('[data-tab="work"]').click();
    await pause(300);
  })()`;
  const pages = await inApp(["/?agent=planner"], { afterRoute, width: 390, height: 800, shot: "phone-work" });
  assert.deepEqual(problems(pages), [], "ошибки на странице");
});

test("компьютер 1600 px: вкладки «Работа» нет, ящик — полосой внизу, как было", { skip, timeout: 150_000 }, async () => {
  const afterRoute = `(async () => {${PAGE_HELPERS}
    if (!await until(() => ac() && !ac().hidden && ac().querySelector('[data-tab]'))) { fail("карточка не открылась"); return; }
    if (ac().querySelector('[data-tab="work"]')) fail("на компьютере — вкладка «Работа»");
    const dock = document.getElementById("term-dock");
    if (dock.closest("#agent-card") || dock.hidden || dock.classList.contains("embedded")) fail("ящик не внизу");
  })()`;
  const pages = await inApp(["/?agent=planner"], { afterRoute, width: 1600, height: 900 });
  assert.deepEqual(problems(pages), [], "ошибки на странице");
});
