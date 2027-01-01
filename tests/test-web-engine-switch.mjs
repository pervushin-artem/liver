// «Кто отвечает» на странице агента и «Тестовый вопрос» в его карточке — в настоящем окне
// программы Liver (Electron без показа на экране). Панель — настоящий сервер на временных
// данных; сервер моделей и DeepSeek подменены (createPanel({localModels, deepseekRoutes,
// platform})), а запросы перевода и вопроса страница шлёт в подменённый fetch (ответ сервера
// задан в тесте) — так видны все состояния: варианты по таблице движков, предупреждение Windows
// и галочка «Понимаю…», согласие на DeepSeek, код 2FA, ответ и ошибка вопроса.
//
// Нужен Electron из desktop/node_modules (npm ci в desktop); его нет — тест пропускается.
// LIVER_E2E_ES_SHOTS=<папка> — снимки окна туда (es-<состояние>-<номер>.png).

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { removeTestDir } from "./helpers/cleanup.mjs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { launchAuthorization } from "../web-panel/auth.mjs";
import { startServer } from "../web-panel/server.mjs";
import { cleanEnv, cleanPanelOptions } from "./helpers/clean-machine.mjs";
import { readCatalog } from "../console-core/model-install.mjs";
import { CONSENT_VERSION, configFile } from "../console-core/model-server/index.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const ELECTRON = join(ROOT, "desktop", "node_modules", "electron", "dist", process.platform === "win32" ? "electron.exe" : process.platform === "darwin" ? "Electron.app/Contents/MacOS/Electron" : "electron");
const HARNESS = join(ROOT, "tests", "fixtures", "desktop-e2e.cjs");
const skip = !existsSync(ELECTRON) ? "нет Electron (npm ci в desktop)"
  : process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY ? "нет экрана (Linux без DISPLAY)" : false;
const SHOTS = process.env.LIVER_E2E_ES_SHOTS || "";

const CATALOG = readCatalog();
const BIG = CATALOG.models.find((m) => m.role === "default");
const TOKEN = "123456789:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

/** Сервер моделей: включён (модель стоит) или нет; DeepSeek: включён с ключом или нет. */
function writeModels(env, { local = true, deepseek = true } = {}) {
  mkdirSync(dirname(configFile(env)), { recursive: true });
  const at = new Date().toISOString();
  writeFileSync(configFile(env), JSON.stringify({
    enabled: local, engine: "b13368-vulkan", model: BIG.file, modelId: BIG.id, template: BIG.template,
    deepseek: { enabled: deepseek, consentAt: at, consentVersion: CONSENT_VERSION, consents: { helper: at } },
  }));
}

async function prepareAgents(env) {
  const { addProject, emptyConfig, saveConfig } = await import("../console-core/config.mjs");
  const { createAgent } = await import("../console-core/provision.mjs");
  const { configPath } = await import("../console-core/paths.mjs");
  const path = configPath(env);
  saveConfig(addProject(emptyConfig(), { id: "home", name: "Дом", workDir: join(env.AGENT_CONSOLE_HOME, "..", "home") }), path);
  createAgent({ id: "coder", engine: "codex", project: "home", purpose: "Кодер", token: TOKEN, allowedUsers: ["42"], prompt: "роль" }, { env, path, writeToken: () => {} });
  const { readConfig } = await import("../console-core/model-server/index.mjs");
  if (readConfig(env)?.enabled === true) {
    createAgent({ id: "helper", engine: "local", project: "home", purpose: "Помощник", token: TOKEN.replace("1234", "4321"), allowedUsers: ["42"], prompt: "роль" }, { env, path, writeToken: () => {} });
  }
}

const fakeModels = () => ({
  catalog: () => CATALOG,
  server: () => ({ enabled: true, configError: null, running: true, status: { state: "ready", memory: { rssMb: 6100 } } }),
});
// Аккаунты — подставные и подключённые: проверка не зависит от входа на машине (в CI его нет).
const fakeAccounts = () => ({ status: async () => ({ claude: { installed: true, connected: true, plan: "max" }, codex: { installed: true, connected: true, plan: "plus" } }) });
const fakeDeepseek = (keySaved) => ({ hasKey: () => keySaved, writeKey: () => {}, removeKey: () => {}, alive: () => true, ensure: () => "running", reload: async () => {}, stop: async () => {}, check: async () => ({}) });

/** Панель на временных данных; маршруты — в окне Electron без показа на экране. */
async function inApp(routes, { platform = "win32", local = true, deepseek = true, keySaved = true, afterRoute, width, shot, waitMs = 1500 } = {}) {
  const home = mkdtempSync(join(tmpdir(), "ac-es-"));
  const env = cleanEnv(home);
  mkdirSync(env.AGENT_CONSOLE_HOME, { recursive: true });
  writeFileSync(join(env.AGENT_CONSOLE_HOME, "settings.json"), JSON.stringify({ language: "ru", consoles: "liver" }));
  writeModels(env, { local, deepseek });
  await prepareAgents(env);
  const secret = "es-e2e-secret-0123456789abcdef";
  const server = await startServer({ env, port: 0, secret, ...cleanPanelOptions(), startSupervisor: async () => {}, localModels: fakeModels(), deepseekRoutes: fakeDeepseek(keySaved), accounts: fakeAccounts(), platform });
  try {
    const response = await fetch(`http://127.0.0.1:${server.port}/api/launch-code`, { method: "POST", headers: { Authorization: launchAuthorization(secret).header } });
    const { url } = await response.json();
    const jobFile = join(home, "job.json"), reportFile = join(home, "report.json");
    const capture = SHOTS && shot ? join(SHOTS, `es-${shot}-{i}.png`) : undefined;
    if (capture) mkdirSync(SHOTS, { recursive: true });
    writeFileSync(jobFile, JSON.stringify({ url, routes, waitMs, afterRoute, capture, width }));
    await promisify(execFile)(ELECTRON, [HARNESS, jobFile, reportFile], { windowsHide: true, timeout: 150_000 });
    const { pages } = JSON.parse(readFileSync(reportFile, "utf8"));
    // Окно не дошло до страниц (desktop-e2e.cjs, «(load)») — его ошибка в тексте отказа.
    assert.deepEqual(pages.map((p) => p.route), routes, `открылись все страницы: ${pages.filter((p) => p.route === "(load)").map((p) => p.errors.join(" | ")).join("; ")}`);
    return pages;
  } finally {
    await new Promise((resolve) => server.server.close(resolve));
    removeTestDir(home);
  }
}
const problems = (pages) => pages.filter((p) => p.errors.length).map((p) => `${p.route}: ${p.errors.join(" | ")}`);

// Помощники страницы. Подменённый fetch: запросы перевода, вопроса и кода отвечает тест
// (window.__answers[путь] — очередь ответов {status, body}), видны в window.__sent.
const PAGE_HELPERS = `
  const pause = (ms) => new Promise((r) => setTimeout(r, ms));
  const fail = (what) => window.__e2e.push(what);
  const until = async (check, ms = 8000) => { const end = Date.now() + ms; while (Date.now() < end) { if (check()) return true; await pause(120); } return false; };
  const card = () => document.querySelector('[data-card="engine"]');
  const text = () => (card()?.innerText ?? "").replace(/\\s+/g, " ");
  const has = (re, what) => { if (!re.test(text())) fail(what + ": " + text().slice(0, 500)); };
  const hasNot = (re, what) => { if (re.test(text())) fail(what + ": " + text().slice(0, 500)); };
  const choices = () => [...(card()?.querySelectorAll(".choice") ?? [])].map((c) => c.querySelector("b").textContent);
  const pickChoice = (re) => { const c = [...card().querySelectorAll(".choice")].find((x) => re.test(x.querySelector("b").textContent)); if (!c) fail("нет варианта " + re); else c.click(); };
  const go = () => card().querySelector('[data-act="switch-engine"]').click();
  window.__sent = [];
  window.__answers = {};
  window.confirm = () => true;
  const realFetch = window.fetch.bind(window);
  window.fetch = async (url, init = {}) => {
    const path = String(url);
    const queue = Object.entries(window.__answers).find(([p]) => path.endsWith(p))?.[1];
    if (queue && queue.length && (init.method ?? "GET") === "POST") {
      window.__sent.push({ path, body: init.body ? JSON.parse(init.body) : null });
      const a = queue.shift();
      return new Response(JSON.stringify(a.body), { status: a.status ?? 200, headers: { "content-type": "application/json" } });
    }
    return realFetch(url, init);
  };
  const noOverflow = (where) => {
    const shown = (document.querySelector("main")?.innerText ?? "") + " " + (document.getElementById("agent-card")?.innerText ?? "");
    if (/\\bnull\\b|undefined|NaN|\\{[a-z_]+\\}|(agent\\.engine|probe|local|deepseek)\\.[a-z]/.test(shown)) fail(where + ": сырой текст: " + shown.replace(/\\s+/g, " ").match(/.{0,120}(\\bnull\\b|undefined|NaN|\\{[a-z_]+\\}|(agent\\.engine|probe|local|deepseek)\\.[a-z]).{0,40}/)?.[0]);
    const doc = document.documentElement;
    if (doc.scrollWidth > doc.clientWidth + 1) fail(where + ": страница шире окна " + doc.scrollWidth + " > " + doc.clientWidth);
    for (const el of document.querySelectorAll('[data-card="engine"] *, #agent-card [data-sec="probe"] *')) {
      const r = el.getBoundingClientRect();
      if (r.width && r.right > window.innerWidth + 1) { fail(where + ": вылезает " + el.tagName + "." + el.className + " " + Math.round(r.right) + " > " + window.innerWidth); break; }
    }
  };
`;

test("Windows: все движки таблицы; модель этой машины — с предупреждением и «Понимаю…»; что будет с разговором — словами", { skip, timeout: 120_000 }, async () => {
  const afterRoute = `(async () => {${PAGE_HELPERS}
    if (!await until(() => card())) { fail("нет карточки «Кто отвечает»"); return; }
    has(/Кто отвечает/, "заголовок");
    has(/Сейчас агенту отвечает ChatGPT/, "кто сейчас — словом панели «ChatGPT», не «Codex»");
    has(/последние сообщения вашей личной переписки с агентом \\(до 30\\) и задания, которые агент ставил себе сам.*Прежний разговор не стирается — он отложен в папке агента/, "что будет с разговором");
    const list = choices().join(" | ");
    if (list !== "Claude | Модель на этом компьютере | DeepSeek (облако)") fail("варианты: " + list);
    if (!card().querySelector('[data-act="switch-engine"]').disabled) fail("кнопка без выбора открыта");
    pickChoice(/Модель на этом компьютере/);
    await pause(100);
    if (!card().querySelector('[data-warn="windows"]')) fail("нет предупреждения Windows");
    has(/читать он сможет любые ваши файлы и отправить их в интернет/, "суть предупреждения");
    if (card().querySelector('[data-consent="cloud"]')) fail("галочка DeepSeek у модели этой машины");
    if (card().querySelector('select[name="model"]').value !== ${JSON.stringify(BIG.id)}) fail("модель — не та, что стоит");
    noOverflow("модель этой машины");
    window.__answers["/api/agents/coder/engine"] = [{ body: { message: "Переведён." } }];
    go();
    await pause(200);
    has(/Отметьте, что понимаете риск/, "без галочки — отказ");
    if (window.__sent.length) fail("без галочки ушёл запрос");
    card().querySelector('[data-consent="windows"] input').click();
    go();
    if (!await until(() => window.__sent.length === 1)) { fail("с галочкой запрос не ушёл"); return; }
    const sent = window.__sent[0].body;
    if (sent.engine !== "local" || sent.model !== ${JSON.stringify(BIG.id)} || "consent" in sent) fail("тело запроса: " + JSON.stringify(sent));
  })()`;
  const pages = await inApp(["/agent/coder"], { afterRoute, shot: "local-win", waitMs: 2000 });
  assert.deepEqual(problems(pages), [], "ошибки на странице");
});

test("DeepSeek: согласие на агента и галочка Windows; сервер просит код 2FA — окно кода, вход и повтор", { skip, timeout: 120_000 }, async () => {
  const afterRoute = `(async () => {${PAGE_HELPERS}
    if (!await until(() => card())) { fail("нет карточки"); return; }
    pickChoice(/DeepSeek/);
    await pause(100);
    if (!card().querySelector('[data-warn="cloud"]')) fail("нет текста про облако");
    has(/уйдёт в DeepSeek \\(КНР\\)/, "суть согласия");
    if (!card().querySelector('[data-warn="windows"]')) fail("нет предупреждения Windows у DeepSeek");
    has(/в том числе в DeepSeek/, "предупреждение — про DeepSeek");
    window.__answers["/api/agents/coder/engine"] = [{ status: 403, body: { error: "Нужен код", needs: "code" } }, { body: { message: "Переведён на DeepSeek." } }];
    window.__answers["/api/elevate"] = [{ body: { enrolled: true } }];
    card().querySelector('[data-consent="windows"] input').click();
    go();
    await pause(200);
    has(/Отметьте согласие: данные этого агента уходят в DeepSeek/, "без согласия — отказ");
    card().querySelector('[data-consent="cloud"] input').click();
    go();
    if (!await until(() => document.querySelector(".code-dialog"))) { fail("окна кода нет"); return; }
    document.querySelector(".code-dialog input").value = "123456";
    document.querySelector(".code-dialog form").requestSubmit();
    if (!await until(() => window.__sent.length === 3)) { fail("после кода нет повтора: " + JSON.stringify(window.__sent)); return; }
    const [first, elevate, retry] = window.__sent;
    if (!first.path.endsWith("/engine") || first.body.engine !== "deepseek" || first.body.consent !== true) fail("первый запрос: " + JSON.stringify(first));
    if (!elevate.path.endsWith("/api/elevate") || elevate.body.code !== "123456") fail("код: " + JSON.stringify(elevate));
    if (JSON.stringify(retry.body) !== JSON.stringify(first.body)) fail("повтор не тот же");
  })()`;
  const pages = await inApp(["/agent/coder"], { afterRoute, shot: "deepseek-2fa", waitMs: 2000 });
  assert.deepEqual(problems(pages), [], "ошибки на странице");
});

test("Настройки: согласие на DeepSeek, пока его не приняли, держит страницу (unfinished.js)", { skip, timeout: 120_000 }, async () => {
  const pages = await inApp(["/settings"], { deepseek: false, keySaved: true, waitMs: 2000, afterRoute: `(async () => {${PAGE_HELPERS}
    const box = () => document.querySelector('[data-card="deepseek"] input[name="deepseekConsent"]');
    if (!await until(box)) { fail("нет согласия"); return; }
    if (LiverUnfinished.held() !== "") fail("до согласия держит «" + LiverUnfinished.held() + "»");
    box().click();
    box().checked = false;   // держать должно согласие, а не поле
    if (LiverUnfinished.held() !== "deepseek") fail("согласие: держит «" + LiverUnfinished.held() + "»");
  })()` });
  assert.deepEqual(problems(pages), [], "ошибки на странице");
});

test("Linux: без предупреждения Windows; выключенные модель этой машины и DeepSeek — подсказки, где включить; Claude — без галочек", { skip, timeout: 120_000 }, async () => {
  const linux = await inApp(["/agent/coder"], { platform: "linux", waitMs: 2000, afterRoute: `(async () => {${PAGE_HELPERS}
    if (!await until(() => card())) { fail("нет карточки"); return; }
    pickChoice(/Модель на этом компьютере/);
    await pause(100);
    if (card().querySelector('[data-warn="windows"], [data-consent]')) fail("на Linux — предупреждение или галочка у модели этой машины");
    pickChoice(/DeepSeek/);
    await pause(100);
    if (card().querySelector('[data-warn="windows"], [data-consent="windows"]')) fail("на Linux — предупреждение Windows у DeepSeek");
    if (!card().querySelector('[data-consent="cloud"]')) fail("согласие на DeepSeek нужно и на Linux");
  })()` });
  assert.deepEqual(problems(linux), [], "Linux");

  const off = await inApp(["/agent/coder"], { local: false, deepseek: false, keySaved: false, waitMs: 2000, shot: "off", afterRoute: `(async () => {${PAGE_HELPERS}
    if (!await until(() => card())) { fail("нет карточки"); return; }
    if (choices().join(" | ") !== "Claude") fail("варианты при выключенных: " + choices().join(" | "));
    has(/Модель на этом компьютере — сначала поставьте её и включите сервер моделей в разделе Настройки/, "подсказка модели этой машины");
    has(/DeepSeek \\(облако\\) — сначала сохраните ключ и включите DeepSeek в разделе Настройки/, "подсказка DeepSeek");
    if (!card().querySelector('[data-off="local"] a[href="#/settings"]')) fail("нет ссылки на Настройки");
    pickChoice(/Claude/);
    await pause(100);
    if (card().querySelector("[data-warn], [data-consent]")) fail("у Claude — галочки");
    noOverflow("выключенные");
    window.__answers["/api/agents/coder/engine"] = [{ body: { message: "ok" } }];
    go();
    if (!await until(() => window.__sent.length === 1)) { fail("запрос не ушёл"); return; }
    const b = window.__sent[0].body;
    if (b.engine !== "claude" || !b.model || "consent" in b) fail("тело: " + JSON.stringify(b));
  })()` });
  assert.deepEqual(problems(off), [], "выключенные");

  // Ключ DeepSeek не сохранён — DeepSeek не предлагается, даже если включён в настройке.
  const noKey = await inApp(["/agent/coder"], { keySaved: false, waitMs: 2000, afterRoute: `(async () => {${PAGE_HELPERS}
    if (!await until(() => card())) { fail("нет карточки"); return; }
    if (choices().some((c) => /DeepSeek/.test(c))) fail("DeepSeek без ключа: " + choices().join(" | "));
  })()` });
  assert.deepEqual(problems(noKey), [], "без ключа");
});

test("карточка агента на модели этой машины: «Тестовый вопрос» — ответ и время, ошибка модели, сервер не запущен", { skip, timeout: 120_000 }, async () => {
  const afterRoute = `(async () => {${PAGE_HELPERS}
    const ac = document.getElementById("agent-card");
    const sec = () => ac.querySelector('[data-sec="probe"]');
    const st = () => (sec()?.innerText ?? "").replace(/\\s+/g, " ");
    if (!await until(() => ac && !ac.hidden && sec())) { fail("нет «Проверка модели» в карточке"); return; }
    if (!/Панель задаст модели агента один вопрос — «Ответь одним словом: работает\\?».*В Telegram ничего не уходит/.test(st())) fail("пояснение: " + st());
    window.__answers["/api/agents/helper/probe"] = [
      { body: { ok: true, answer: "Работает", ms: 1234 } },
      { body: { ok: false, kind: "warming", error: "Модель ещё загружается — спросите через минуту.", ms: 150 } },
      { status: 409, body: { error: "Сервер моделей не запущен." } },
    ];
    sec().querySelector('[data-act="probe"]').click();
    if (!await until(() => sec()?.querySelector('[data-probe="ok"]'))) { fail("ответа нет: " + st()); return; }
    if (!/Ответ: «Работает» · за 1\\.2 с · /.test(st())) fail("ответ и время: " + st());
    noOverflow("ответ");
    sec().querySelector('[data-act="probe"]').click();
    if (!await until(() => sec()?.querySelector('[data-probe="error"]'))) { fail("ошибки нет: " + st()); return; }
    if (!/Не вышло: Модель ещё загружается — спросите через минуту\\. · за 0\\.2 с/.test(st())) fail("ошибка модели: " + st());
    sec().querySelector('[data-act="probe"]').click();
    if (!await until(() => /Сервер моделей не запущен/.test(st()))) fail("409: " + st());
    if (window.__sent.length !== 3 || window.__sent.some((s) => !s.path.endsWith("/api/agents/helper/probe"))) fail("запросы: " + JSON.stringify(window.__sent));
    noOverflow("ошибка");
  })()`;
  const pages = await inApp(["/?agent=helper"], { afterRoute, shot: "probe", waitMs: 2500 });
  assert.deepEqual(problems(pages), [], "ошибки на странице");
  // У агента Codex вопроса нет.
  const codex = await inApp(["/?agent=coder"], { waitMs: 2500, afterRoute: `(async () => {${PAGE_HELPERS}
    const ac = document.getElementById("agent-card");
    if (!await until(() => ac && !ac.hidden && /Кодер/.test(ac.innerText))) { fail("карточка не открылась"); return; }
    if (ac.querySelector('[data-sec="probe"]')) fail("у агента Codex — тестовый вопрос");
  })()` });
  assert.deepEqual(problems(codex), [], "Codex");
});

for (const width of [700, 760, 1070]) {
  test(`узкое окно ${width} px: «Кто отвечает» и «Проверка модели» без прокрутки вбок`, { skip, timeout: 120_000 }, async () => {
    const pages = await inApp(["/agent/coder", "/?agent=helper"], { width, waitMs: 2200, shot: `w${width}`, afterRoute: `(async () => {${PAGE_HELPERS}
      if (location.hash.startsWith("#/agent/")) {
        if (!await until(() => card())) { fail("нет карточки"); return; }
        pickChoice(/DeepSeek/);
        await pause(150);
        card().scrollIntoView();
      } else {
        const ac = document.getElementById("agent-card");
        if (!await until(() => ac && ac.querySelector('[data-sec="probe"]'))) { fail("нет проверки"); return; }
        window.__answers["/api/agents/helper/probe"] = [{ body: { ok: true, answer: "Работает-работает-работает-работает-работает-работает-работает", ms: 2100 } }];
        ac.querySelector('[data-act="probe"]').click();
        await until(() => ac.querySelector('[data-probe="ok"]'));
        ac.querySelector('[data-sec="probe"]').scrollIntoView();
      }
      noOverflow(location.hash);
    })()` });
    assert.deepEqual(problems(pages), [], "вылезает за окно");
  });
}
