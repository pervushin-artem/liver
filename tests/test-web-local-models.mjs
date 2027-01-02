// «Модели на этом компьютере» в настоящем окне программы Liver (без показа на экране):
// карточка настроек во всех состояниях установки и сервера моделей, вариант мастера с
// предупреждением Windows и честная карточка агента. Ответы установщика и сервера моделей
// подменены (createPanel({localModels})) — ничего не качается; каталог и совет по железу —
// настоящие (console-core/local-models.json, recommend).
//
// Нужен Electron из desktop/node_modules (npm ci в desktop); его нет — тест пропускается.
// LIVER_E2E_LM_SHOTS=<папка> — снимки окна туда (lm-<состояние>-<номер>.png).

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
import { InstallError } from "../console-core/model-install-base.mjs";
import { readCatalog, recommend } from "../console-core/model-install.mjs";
import { configFile } from "../console-core/model-server/index.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const ELECTRON = join(ROOT, "desktop", "node_modules", "electron", "dist", process.platform === "win32" ? "electron.exe" : process.platform === "darwin" ? "Electron.app/Contents/MacOS/Electron" : "electron");
const HARNESS = join(ROOT, "tests", "fixtures", "desktop-e2e.cjs");
const skip = !existsSync(ELECTRON) ? "нет Electron (npm ci в desktop)"
  : process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY ? "нет экрана (Linux без DISPLAY)" : false;
const SHOTS = process.env.LIVER_E2E_LM_SHOTS || "";

const GiB = 1024 ** 3;
const CATALOG = readCatalog();
const BIG = CATALOG.models.find((m) => m.role === "default");
const SMALL = CATALOG.models.find((m) => m.role === "use_anyway");
// Машина владельца: RTX 5080 16 ГБ, 32 ГБ памяти (железо — как его отдаёт hardware.mjs).
const HW_GPU = {
  platform: "win32", cpu: { arch: "x64", nodeArch: "x64", model: "Intel Core i7" }, memory: { totalBytes: 32 * GiB, availableBytes: 20 * GiB, limitBytes: null },
  gpus: [{ name: "NVIDIA GeForce RTX 5080", vendor: "nvidia", vramBytes: 16 * GiB, integrated: false, driver: "591.44", computeCap: "12.0" }], libc: null, notes: [],
};
// Слабый ноутбук без видеокарты, 8 ГБ: 9B не влезает — только «всё равно маленькую».
const HW_WEAK = { ...HW_GPU, memory: { totalBytes: 8 * GiB, availableBytes: 4 * GiB, limitBytes: null }, gpus: [] };

/** Подменённый установщик: что «стоит», что с сервером, как идёт установка. */
function fakeLocal({ hw = HW_GPU, detectMs = 0, installed = {}, enabled = false, server = null, install = null, external = [], calls = [], acceleration = null, accelerate = null, using = null } = {}) {
  // using — уже скачанная модель в настройке ({source, name, size, catalogId, state}).
  const status = () => ({
    engines: Object.keys(installed).length || using ? [{ dir: "b13368-vulkan", build: "b13368", backend: "vulkan", current: true }] : [],
    models: CATALOG.models.map((m) => ({ id: m.id, file: m.file, state: installed[m.id] ?? "none", bytes: installed[m.id] === "partial" ? 1 * GiB : installed[m.id] ? m.size : 0, size: m.size, active: !using && enabled && installed[m.id] === "installed" })),
    config: using ? { enabled, engine: "b13368-vulkan", model: "sha256-blob", external: using }
      : Object.keys(installed).length ? { enabled, engine: "b13368-vulkan", model: CATALOG.models.find((m) => installed[m.id] === "installed")?.file ?? null, external: null } : null,
  });
  return {
    catalog: () => CATALOG,
    recommend,
    status,
    detect: () => new Promise((resolve) => setTimeout(() => resolve(hw), detectMs)),
    external: () => external,
    server: () => server ?? { enabled, configError: null, running: false, pid: null, gatewayPort: null },
    needs: () => ({ freeBytes: 120 * GiB, models: CATALOG.models.map((m) => ({ id: m.id, backend: "vulkan", downloadBytes: m.size + 30_696_248, diskBytes: Math.ceil((m.size + 61_392_496) * 1.1) + 10 * GiB })) }),
    disable: async () => { calls.push({ disable: true }); },
    remove: async (o) => { calls.push({ remove: o.what, model: o.model }); return status(); },
    install: (o) => { calls.push({ install: o.model, enable: o.enable, anyway: o.anyway }); return install ? install(o) : Promise.resolve({ model: o.model }); },
    acceleration: () => acceleration,
    accelerate: (o) => { calls.push({ accelerate: true }); return accelerate ? accelerate(o) : Promise.resolve({ backend: "cuda" }); },
    useExternal: (o) => { calls.push({ use: o.found.id, enable: o.enable }); return Promise.resolve({ external: true }); },
  };
}

/** Сервер моделей включён в настройке на диске (её читают /api/state и создание агента). */
function writeModelServerConfig(env, enabled) {
  mkdirSync(dirname(configFile(env)), { recursive: true });
  writeFileSync(configFile(env), JSON.stringify({ enabled, engine: "b13368-vulkan", model: BIG.file, modelId: BIG.id, template: BIG.template }));
}

const TOKEN = "123456789:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
async function prepareLocalAgent(env) {
  const { addProject, emptyConfig, saveConfig } = await import("../console-core/config.mjs");
  const { createAgent } = await import("../console-core/provision.mjs");
  const { configPath } = await import("../console-core/paths.mjs");
  const path = configPath(env);
  saveConfig(addProject(emptyConfig(), { id: "home", name: "Дом", workDir: join(env.AGENT_CONSOLE_HOME, "..", "home") }), path);
  const { stateDir } = createAgent({ id: "helper", engine: "local", project: "home", purpose: "Помощник", token: TOKEN, allowedUsers: ["42"], prompt: "роль" }, { env, path, writeToken: () => {} });
  // Мост записал: шлюз доступен, последний ход остановлен пределом действий.
  mkdirSync(join(stateDir, "state"), { recursive: true });
  writeFileSync(join(stateDir, "state", "state.json"), JSON.stringify({ localModels: { at: new Date().toISOString(), ok: true, reason: null, lastLimit: { kind: "tool_calls", at: new Date(Date.now() - 5 * 60_000).toISOString() } } }));
}

/** Панель на временных данных с подменённым установщиком; маршруты — в окне Electron. */
async function inApp(routes, { localModels, platform = "win32", prepare, afterRoute, width, shot, waitMs = 1500 } = {}) {
  const home = mkdtempSync(join(tmpdir(), "ac-lm-"));
  const env = cleanEnv(home);
  mkdirSync(env.AGENT_CONSOLE_HOME, { recursive: true });
  writeFileSync(join(env.AGENT_CONSOLE_HOME, "settings.json"), JSON.stringify({ language: "ru", consoles: "liver" }));
  await prepare?.(env);
  const secret = "lm-e2e-secret-0123456789abcdef";
  // Машина — чистая (tests/helpers/clean-machine.mjs): аккаунты не подключены, в шапке — «Подключить»,
  // как на только что поднятой машине CI; профиль, обновления и железо — не этого компьютера.
  const server = await startServer({ env, port: 0, secret, ...cleanPanelOptions(), startSupervisor: async () => {}, ...(localModels ? { localModels } : {}), platform });
  try {
    const response = await fetch(`http://127.0.0.1:${server.port}/api/launch-code`, { method: "POST", headers: { Authorization: launchAuthorization(secret).header } });
    const { url } = await response.json();
    const jobFile = join(home, "job.json"), reportFile = join(home, "report.json");
    const capture = SHOTS && shot ? join(SHOTS, `lm-${shot}-{i}.png`) : undefined;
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

// Общие помощники страницы: ждать, проверять текст карточки, ширину.
const PAGE_HELPERS = `
  const pause = (ms) => new Promise((r) => setTimeout(r, ms));
  const fail = (what) => window.__e2e.push(what);
  const card = () => document.querySelector('[data-card="local-models"]');
  const text = () => (card()?.innerText ?? "").replace(/\\s+/g, " ");
  const has = (re, what) => { if (!re.test(text())) fail(what + ": " + text().slice(0, 300)); };
  const hasNot = (re, what) => { if (re.test(text())) fail(what + ": " + text().slice(0, 300)); };
  const until = async (check, ms = 8000) => { const end = Date.now() + ms; while (Date.now() < end) { if (check()) return true; await pause(150); } return false; };
  const noOverflow = (where) => {
    const shown = text() + " " + (document.querySelector(".wz")?.innerText ?? "") + " " + (document.getElementById("agent-card")?.innerText ?? "");
    if (/\bnull\b|undefined|NaN|\{[a-z_]+\}|local\.[a-z]/.test(shown)) fail(where + ": сырой текст: " + shown.match(/.{0,40}(\bnull\b|undefined|NaN|\{[a-z_]+\}|local\.[a-z]).{0,40}/)?.[0]);
    const doc = document.documentElement;
    if (doc.scrollWidth > doc.clientWidth + 1) fail(where + ": страница шире окна " + doc.scrollWidth + " > " + doc.clientWidth);
    for (const el of document.querySelectorAll('[data-card="local-models"] *, .wz-card *')) {
      const r = el.getBoundingClientRect();
      if (r.width && r.right > window.innerWidth + 1) { fail(where + ": вылезает " + el.tagName + "." + el.className + " " + Math.round(r.right) + " > " + window.innerWidth); break; }
    }
  };
`;

test("Настройки: не установлено → железо простыми словами, лицензии, место; установка с ходом и отменой", { skip, timeout: 180_000 }, async () => {
  const calls = [];
  // Ход установки: модель скачивается, ответ не приходит, пока не отменят.
  const install = ({ onProgress, signal }) => new Promise((_, reject) => {
    onProgress({ step: "model", done: 2 * GiB, total: BIG.size, speed: 25 * 1024 ** 2, eta: 140 });
    signal.addEventListener("abort", () => reject(new InstallError("cancelled")));
  });
  const localModels = fakeLocal({ detectMs: 2500, calls, install, external: [{ id: "0123456789abcdef", source: "ollama", name: "qwen3:8b", path: "/x/blob", size: 5.2 * GiB, catalogId: null, verified: false }] });
  const afterRoute = `(async () => {${PAGE_HELPERS}
    if (!await until(() => card(), 5000)) { fail("карточки нет"); return; }
    if (!card().querySelector(".lm-loading")) fail("пока узнаётся железо — нет «Смотрю…»");
    if (!await until(() => !card().querySelector(".lm-loading"))) { fail("карточка не дождалась ответа"); return; }
    has(/Видеокарта NVIDIA GeForce RTX 5080, 16(\\.0)? ГБ видеопамяти/, "железо");
    has(/Подойдёт модель Qwen3\\.5 9B/, "совет");
    has(/llama\\.cpp \\(лицензия MIT\\).*Qwen3\\.5 9B \\(лицензия Apache-2\\.0\\)/, "лицензии");
    has(/Скачать: 5\\.\\d ГБ\\. Места нужно 1\\d\\.\\d ГБ с запасом, свободно 120 ГБ/, "размер и место");
    has(/На Windows агент на этой модели видит всё/, "предупреждение Windows");
    has(/Уже скачанные модели на этом компьютере.*Ollama: qwen3:8b.*своя модель — без гарантий.*Использовать/, "Ollama — с «Использовать»");
    hasNot(/Всё равно поставить/, "маленькая модель — не на виду, когда подходит большая");
    noOverflow("не установлено");
    card().querySelector('[data-act="install"]').click();
    if (!await until(() => card().querySelector(".lm-progress"))) { fail("хода установки нет"); return; }
    has(/Скачиваю модель… Qwen3\\.5 9B/, "шаг");
    has(/3\\d% · 2(\\.0)? ГБ из 5\\.\\d ГБ · 25(\\.0)? МБ\\/с · осталось ~3 мин/, "проценты, байты, скорость, время");
    has(/Окно можно закрыть/, "можно закрыть окно");
    noOverflow("установка");
    card().scrollIntoView();
  })()`;
  const pages = await inApp(["/settings"], { localModels, afterRoute, shot: "installing", waitMs: 600 });
  assert.deepEqual(problems(pages), [], "ошибки на странице");
  assert.deepEqual(calls.filter((c) => c.install), [{ install: BIG.id, enable: true, anyway: false }], "ставит рекомендуемую и включает сервер");

  // Отмена: кнопка «Отменить» — установка останавливается, скачанное сохраняется.
  const cancelCalls = [];
  const cancelPages = await inApp(["/settings"], { localModels: fakeLocal({ calls: cancelCalls, install }), waitMs: 600, afterRoute: `(async () => {${PAGE_HELPERS}
    await until(() => card()?.querySelector('[data-act="install"]'));
    card().querySelector('[data-act="install"]').click();
    await until(() => card().querySelector('[data-act="cancel"]'));
    card().querySelector('[data-act="cancel"]').click();
    if (!await until(() => /Установка отменена\\. Скачанное сохранено/.test(text()))) fail("после отмены: " + text().slice(0, 300));
  })()` });
  assert.deepEqual(problems(cancelPages), [], "ошибки при отмене");
});

test("Настройки: ошибка установки — человеческий текст и «Скачать заново»; мало места — предупреждение", { skip, timeout: 120_000 }, async () => {
  const calls = [];
  const localModels = fakeLocal({ calls, install: () => Promise.reject(new InstallError("engine_blocked", { file: "llama-server.exe" })) });
  localModels.needs = () => ({ freeBytes: 8 * GiB, models: CATALOG.models.map((m) => ({ id: m.id, backend: "vulkan", downloadBytes: m.size, diskBytes: 17 * GiB })) });
  const afterRoute = `(async () => {${PAGE_HELPERS}
    await until(() => card()?.querySelector('[data-act="install"]'));
    if (!card().querySelector('[data-warn="disk"]')) fail("нет предупреждения о месте");
    has(/Места мало: нужно 17(\\.0)? ГБ, свободно 8(\\.0)? ГБ/, "мало места");
    card().querySelector('[data-act="install"]').click();
    if (!await until(() => card().querySelector('[data-act="retry"]'))) { fail("нет «Скачать заново»: " + text().slice(0, 300)); return; }
    has(/Не установилось.*llama-server\\.exe.*антивирус.*исключения/, "текст про антивирус");
    noOverflow("ошибка");
    card().scrollIntoView();
  })()`;
  const pages = await inApp(["/settings"], { localModels, afterRoute, shot: "error", waitMs: 600 });
  assert.deepEqual(problems(pages), [], "ошибки на странице");
});

test("Настройки: установлено и выключено — «Включить» включает без скачивания, удаление называет гигабайты", { skip, timeout: 120_000 }, async () => {
  const calls = [];
  const localModels = fakeLocal({ calls, installed: { [BIG.id]: "installed" }, enabled: false });
  const afterRoute = `(async () => {${PAGE_HELPERS}
    await until(() => card()?.querySelector(".lm-installed"));
    has(/Установлено: Qwen3\\.5 9B, 5\\.\\d ГБ/, "что стоит");
    has(/Сервер моделей: выключен/, "сервер выключен");
    has(/агенты на этой модели не отвечают/, "что значит «выключен»");
    has(/Удалить модель \\(5\\.\\d ГБ\\)/, "удаление с размером");
    if (card().querySelector('[data-act="install"]')) fail("кнопка установки при установленной модели");
    if (/null/.test(text())) fail("«null» в тексте карточки");
    card().scrollIntoView();
    card().querySelector('[data-act="enable"]').click();
    await pause(800);
  })()`;
  const pages = await inApp(["/settings"], { localModels, afterRoute, shot: "disabled", waitMs: 600, prepare: (env) => writeModelServerConfig(env, false) });
  assert.deepEqual(problems(pages), [], "ошибки на странице");
  assert.deepEqual(calls.filter((c) => c.install), [{ install: BIG.id, enable: true, anyway: true }], "«Включить» — та же установка с enable");
});

test("Настройки: сервер готов (память) и сервер с ошибкой (не хватило памяти) — понятные слова", { skip, timeout: 120_000 }, async () => {
  const ready = fakeLocal({ installed: { [BIG.id]: "installed" }, enabled: true, server: { enabled: true, running: true, status: { state: "ready", memory: { rssMb: 7100 } } } });
  const pages = await inApp(["/settings"], { localModels: ready, waitMs: 600, prepare: (env) => writeModelServerConfig(env, true), afterRoute: `(async () => {${PAGE_HELPERS}
    await until(() => card()?.querySelector(".lm-installed"));
    has(/Сервер моделей: готов · занимает 7100 МБ памяти/, "готов и память");
    if (!card().querySelector('[data-act="disable"]')) fail("нет «Выключить»");
  })()` });
  assert.deepEqual(problems(pages), [], "готов");

  const broken = fakeLocal({ installed: { [BIG.id]: "installed" }, enabled: true, server: { enabled: true, running: true, status: { state: "failed", lastError: { kind: "out_of_memory", at: new Date().toISOString() } } } });
  const errPages = await inApp(["/settings"], { localModels: broken, waitMs: 600, prepare: (env) => writeModelServerConfig(env, true), afterRoute: `(async () => {${PAGE_HELPERS}
    await until(() => card()?.querySelector(".lm-installed"));
    has(/Сервер моделей: ошибка — не хватило памяти/, "ошибка словами");
    if (!card().querySelector('[data-act="retry"]')) fail("нет «Скачать заново» при ошибке сервера");
  })()` });
  assert.deepEqual(problems(errPages), [], "ошибка сервера");
});

test("Настройки: ускорение CUDA — предложение с размером и ходом; включено с откатом на Vulkan и «Убрать»; не встало — понятно и «ещё раз»", { skip, timeout: 180_000 }, async () => {
  const rec = recommend(HW_GPU, CATALOG);
  const offer = { cuda: rec.acceleration.cuda, state: "none", downloadBytes: rec.acceleration.downloadBytes, diskBytes: 12 * GiB, installedBytes: 0 };
  const calls = [];
  const pending = ({ onProgress }) => new Promise(() => { onProgress({ step: "acceleration", done: 100 * 1024 ** 2, total: rec.acceleration.downloadBytes, speed: 20 * 1024 ** 2, eta: 30 }); });
  const ready = { enabled: true, running: true, status: { state: "ready", memory: { rssMb: 7100 } } };
  const pages = await inApp(["/settings"], { localModels: fakeLocal({ calls, installed: { [BIG.id]: "installed" }, enabled: true, server: ready, acceleration: offer, accelerate: pending }), waitMs: 600, shot: "cuda-offer",
    prepare: (env) => writeModelServerConfig(env, true), afterRoute: `(async () => {${PAGE_HELPERS}
    if (!await until(() => card()?.querySelector('[data-accel="none"]'))) { fail("нет предложения ускорения: " + text().slice(0, 400)); return; }
    has(/Ускорение CUDA Для видеокарты NVIDIA есть сборка CUDA 13: модель отвечает быстрее, чем на Vulkan\\. Скачать: \\d+ МБ, места нужно 12 ГБ с запасом\\. Не запустится — панель сама вернётся к Vulkan/, "предложение");
    has(/Включить ускорение CUDA \\(\\d+ МБ\\)/, "кнопка с размером");
    noOverflow("ускорение — предложение");
    card().querySelector('[data-act="accel-on"]').click();
    if (!await until(() => card().querySelector(".lm-progress"))) { fail("нет хода: " + text().slice(0, 300)); return; }
    has(/Скачиваю ускорение CUDA…/, "шаг ускорения");
    has(/Окно можно закрыть/, "можно закрыть окно");
  })()` });
  assert.deepEqual(problems(pages), [], "предложение");
  assert.deepEqual(calls.filter((c) => c.accelerate), [{ accelerate: true }]);

  const active = { cuda: "13", state: "active", downloadBytes: 0, diskBytes: 0, installedBytes: 1.2 * GiB };
  const fellBack = { enabled: true, running: true, status: { state: "ready", memory: { rssMb: 7100 }, fallback: { from: "cuda", kind: "engine_exited", at: new Date().toISOString() } } };
  const removeCalls = [];
  const on = await inApp(["/settings"], { localModels: fakeLocal({ calls: removeCalls, installed: { [BIG.id]: "installed" }, enabled: true, server: fellBack, acceleration: active }), waitMs: 600, shot: "cuda-fallback",
    prepare: (env) => writeModelServerConfig(env, true), afterRoute: `(async () => {${PAGE_HELPERS}
    if (!await until(() => card()?.querySelector('[data-accel="active"]'))) { fail("нет блока ускорения: " + text().slice(0, 400)); return; }
    has(/Включено: CUDA 13/, "включено");
    if (!card().querySelector('[data-warn="cuda-fallback"]')) fail("нет предупреждения об откате");
    has(/CUDA не запустилась — модель работает на Vulkan/, "откат словами");
    has(/Убрать ускорение \\(1\\.2 ГБ\\)/, "убрать с размером");
    if (card().querySelector('[data-act="accel-on"]')) fail("«Включить» при включённом");
    noOverflow("ускорение — откат");
    window.confirm = () => true;
    card().querySelector('[data-act="accel-off"]').click();
    await pause(800);
  })()` });
  assert.deepEqual(problems(on), [], "включено");
  assert.deepEqual(removeCalls.filter((c) => c.remove), [{ remove: "acceleration", model: undefined }]);

  const failed = await inApp(["/settings"], { localModels: fakeLocal({ installed: { [BIG.id]: "installed" }, enabled: true, server: ready, acceleration: offer, accelerate: () => Promise.reject(new InstallError("no_device", { backend: "cuda" })) }), waitMs: 600,
    prepare: (env) => writeModelServerConfig(env, true), afterRoute: `(async () => {${PAGE_HELPERS}
    await until(() => card()?.querySelector('[data-act="accel-on"]'));
    card().querySelector('[data-act="accel-on"]').click();
    if (!await until(() => card().querySelector('[data-act="accel-retry"]'))) { fail("нет «Попробовать ещё раз»: " + text().slice(0, 300)); return; }
    has(/Ускорение не включилось — модель работает на Vulkan, как раньше\\. движок не видит видеокарту \\(cuda\\)/, "причина");
    has(/Сервер моделей: готов/, "модель работает дальше");
    noOverflow("ускорение — ошибка");
  })()` });
  assert.deepEqual(problems(failed), [], "не встало");

  // NVIDIA, но CUDA не подходит — причина словами; стоит другая сборка — «Включить» с размером скачивания.
  const unavailable = { cuda: null, state: "unavailable", downloadBytes: 0, diskBytes: 0, installedBytes: 0, reason: "driver_too_old" };
  const why = await inApp(["/settings"], { localModels: fakeLocal({ installed: { [BIG.id]: "installed" }, enabled: true, server: ready, acceleration: unavailable }), waitMs: 600,
    prepare: (env) => writeModelServerConfig(env, true), afterRoute: `(async () => {${PAGE_HELPERS}
    if (!await until(() => card()?.querySelector('[data-accel="unavailable"]'))) { fail("нет причины: " + text().slice(0, 400)); return; }
    has(/драйвер видеокарты NVIDIA слишком старый\\. Нужна версия 550 или новее/, "причина словами");
    if (card().querySelector('[data-act="accel-on"]')) fail("«Включить» без подходящего железа");
  })()` });
  assert.deepEqual(problems(why), [], "не подходит");
  const stale = { cuda: "12", state: "idle", downloadBytes: rec.acceleration.downloadBytes, diskBytes: 3 * GiB, installedBytes: 0.8 * GiB };
  const idle = await inApp(["/settings"], { localModels: fakeLocal({ installed: { [BIG.id]: "installed" }, enabled: true, server: ready, acceleration: stale }), waitMs: 600,
    prepare: (env) => writeModelServerConfig(env, true), afterRoute: `(async () => {${PAGE_HELPERS}
    if (!await until(() => card()?.querySelector('[data-accel="idle"]'))) { fail("нет блока: " + text().slice(0, 400)); return; }
    has(/Включить ускорение CUDA \\(\\d+ МБ\\)/, "скачать новую — размер виден");
  })()` });
  assert.deepEqual(problems(idle), [], "другая сборка");

  // Переустановка после обновления llama.cpp: CUDA новой сборки не встала — ускорение снято, сказано почему.
  const dropped = { code: "no_device", key: "models.install.error.no_device", params: { backend: "cuda" } };
  const again = await inApp(["/settings"], { localModels: fakeLocal({ installed: { [BIG.id]: "installed" }, enabled: false, install: (o) => Promise.resolve({ model: o.model, accelerationDropped: dropped }) }), waitMs: 600,
    prepare: (env) => writeModelServerConfig(env, false), afterRoute: `(async () => {${PAGE_HELPERS}
    await until(() => card()?.querySelector('[data-act="enable"]'));
    card().querySelector('[data-act="enable"]').click();
    if (!await until(() => card().querySelector('[data-warn="accel-dropped"]'))) { fail("нет записки: " + text().slice(0, 400)); return; }
    has(/Ускорение CUDA снято: движок не видит видеокарту \\(cuda\\) — нужен свежий драйвер видеокарты\\. Модель работает на Vulkan/, "почему снято");
  })()` });
  assert.deepEqual(problems(again), [], "снято");
});

test("Настройки: слабый компьютер — маленькая модель только за галочкой, с цифрами памяти; Linux — без предупреждения Windows", { skip, timeout: 120_000 }, async () => {
  const calls = [];
  const localModels = fakeLocal({ hw: { ...HW_WEAK, platform: "linux", libc: { family: "glibc", version: "2.39" } }, calls });
  const afterRoute = `(async () => {${PAGE_HELPERS}
    await until(() => card()?.querySelector(".lm-small"));
    has(/Отдельной видеокарты нет/, "без видеокарты");
    has(/Модели Qwen3\\.5 9B нужно \\d+(\\.\\d)? ГБ памяти — на компьютере с 8 ГБ ей не хватит места рядом с системой и программами/, "почему большая не влезает");
    has(/в проверке она выполняла чужие команды.*Ей нужно \\d(\\.\\d)? ГБ памяти, а на компьютере всего 8 ГБ/, "предупреждение с цифрами");
    hasNot(/На Windows/, "предупреждение Windows на Linux");
    const go = card().querySelector('[data-act="anyway"]');
    if (!go.disabled) fail("«Всё равно поставить» без галочки");
    const held = (want, what) => { if (LiverUnfinished.held() !== want) fail(what + ": держит «" + LiverUnfinished.held() + "»"); };
    held("", "до галочки");
    card().querySelector(".lm-small input[type=checkbox]").click();
    if (go.disabled) fail("галочка не открыла кнопку");
    for (const field of card().querySelectorAll("input")) field.checked = false;   // держать должно согласие, а не поле
    held("local-models", "согласие дано");
    go.click();
    await pause(600);
  })()`;
  const pages = await inApp(["/settings"], { localModels, platform: "linux", afterRoute, waitMs: 600 });
  assert.deepEqual(problems(pages), [], "ошибки на странице");
  assert.deepEqual(calls.filter((c) => c.install), [{ install: SMALL.id, enable: true, anyway: true }]);
});

test("мастер: модель этой машины — с пределами простыми словами; на Windows — предупреждение и галочка, без неё дальше нельзя", { skip, timeout: 120_000 }, async () => {
  const localModels = fakeLocal({ installed: { [BIG.id]: "installed" }, enabled: true, server: { enabled: true, running: true, status: { state: "ready" } } });
  const afterRoute = `(async () => {${PAGE_HELPERS}
    const wz = () => (document.querySelector(".wz")?.innerText ?? "").replace(/\\s+/g, " ");
    const local = [...document.querySelectorAll(".choice")].find((c) => /Модель на этом компьютере/.test(c.innerText));
    if (!local) { fail("нет варианта «Модель на этом компьютере»: " + wz().slice(0, 300)); return; }
    if (local.classList.contains("off") || local.getAttribute("aria-disabled") === "true") fail("при включённом сервере вариант неактивен");
    local.click();
    await pause(200);
    if (!/до 12 действий и 5 сообщений, 3–5 минут; экран компьютера и поиск в интернете ему недоступны/.test(wz())) fail("пределы: " + wz().slice(0, 400));
    if (!/Стоит модель Qwen3\\.5 9B/.test(wz())) fail("какая модель");
    if (!document.querySelector('[data-warn="windows"]')) fail("нет предупреждения Windows");
    if (!/читать он сможет любые ваши файлы и отправить их в интернет/.test(wz())) fail("предупреждение без сути");
    noOverflow("мастер");
    const next = [...document.querySelectorAll(".wz-foot button")].find((b) => /Дальше/.test(b.textContent));
    next.click();
    await pause(200);
    if (!/Отметьте, что понимаете риск/.test(wz())) fail("без галочки пустило дальше: " + wz().slice(0, 200));
    document.querySelector(".wz-consent input").click();
    await pause(100);
    [...document.querySelectorAll(".wz-foot button")].find((b) => /Дальше/.test(b.textContent)).click();
    await pause(300);
    if (!/Шаг 2 из/.test(wz())) fail("с галочкой не пустило дальше: " + wz().slice(0, 200));
    // Возврат назад: галочка и выбор сохранились, предупреждение на месте.
    [...document.querySelectorAll(".wz-foot button")].find((b) => /Назад/.test(b.textContent)).click();
    await pause(200);
    if (!document.querySelector(".wz-consent input")?.checked) fail("галочка сбросилась");
  })()`;
  const pages = await inApp(["/new-agent?fresh=1"], { localModels, afterRoute, waitMs: 1200, prepare: (env) => writeModelServerConfig(env, true) });
  assert.deepEqual(problems(pages), [], "ошибки в мастере");

  // Linux: тот же вариант без предупреждения и без галочки.
  const linux = await inApp(["/new-agent?fresh=1"], { localModels, platform: "linux", waitMs: 1200, prepare: (env) => writeModelServerConfig(env, true), afterRoute: `(async () => {${PAGE_HELPERS}
    const local = [...document.querySelectorAll(".choice")].find((c) => /Модель на этом компьютере/.test(c.innerText));
    if (!local) { fail("нет варианта на Linux"); return; }
    local.click();
    await pause(200);
    if (document.querySelector('[data-warn="windows"], .wz-consent')) fail("предупреждение Windows на Linux");
  })()` });
  assert.deepEqual(problems(linux), [], "мастер на Linux");

  // Сервер моделей выключен — вариант на месте, но неактивен: причина словами и кнопка к карточке «Настроек»,
  // ни щелчок, ни Enter его не выбирают.
  const ru = JSON.parse(readFileSync(join(ROOT, "locales", "ru", "web.json"), "utf8"));
  const off = await inApp(["/new-agent?fresh=1"], { localModels: fakeLocal(), waitMs: 1200, afterRoute: `(async () => {${PAGE_HELPERS}
    const why = ${JSON.stringify(ru["wizard.engine.local_off"])}, open = ${JSON.stringify(ru["wizard.engine.open_settings"])};
    const wz = () => (document.querySelector(".wz")?.innerText ?? "").replace(/\\s+/g, " ");
    const local = () => document.querySelector('.choice[data-engine="local"]');
    if (!await until(() => local())) { fail("вариант при выключенном сервере пропал: " + wz().slice(0, 300)); return; }
    const c = local();
    if (!c.classList.contains("off") || c.getAttribute("aria-disabled") !== "true") fail("вариант при выключенном сервере активен");
    if (c.querySelector(".wz-local, .wz-consent")) fail("у неактивного варианта — пределы или галочка");
    if (!c.innerText.includes(why)) fail("нет причины: " + c.innerText.replace(/\\s+/g, " ").slice(0, 300));
    const link = c.querySelector("a.btn");
    if (link?.textContent !== open || link.getAttribute("href") !== "#/settings?focus=local-models") fail("кнопка в «Настройки»: " + (link && link.getAttribute("href")));
    c.click();
    c.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await pause(200);
    if (local().getAttribute("aria-checked") === "true" || document.querySelector('.choice[aria-checked="true"]')) fail("неактивный вариант выбрался");
    [...document.querySelectorAll(".wz-foot button")].find((b) => /Дальше/.test(b.textContent))?.click();
    await pause(200);
    if (/Шаг 2 из/.test(wz())) fail("без выбора пустило дальше");
  })()` });
  assert.deepEqual(problems(off), [], "мастер без локальной модели");
});

test("карточка агента на модели этой машины: модель, «на этом компьютере», сервер, последняя остановка; без глубины рассуждений", { skip, timeout: 120_000 }, async () => {
  const localModels = fakeLocal({ installed: { [BIG.id]: "installed" }, enabled: true, server: { enabled: true, running: true, status: { state: "sleeping", memory: null } } });
  const afterRoute = `(async () => {${PAGE_HELPERS}
    const ac = document.getElementById("agent-card");
    if (!await until(() => ac && !ac.hidden && /Помощник/.test(ac.innerText))) { fail("карточка не открылась"); return; }
    const t = ac.innerText.replace(/\\s+/g, " ");
    if (!/Qwen3\\.5 9B · на этом компьютере/.test(t)) fail("модель: " + t.slice(0, 400));
    if (/Модель на этом компьютере qwen/i.test(t)) fail("сырое имя движка и id модели");
    if (!/Сервер моделей спит — проснётся на первое сообщение/.test(t)) fail("сервер: " + t.slice(0, 500));
    if (!/Последняя остановка Агент остановлен: больше 12 действий за один ход.*5 мин назад/.test(t)) fail("предел: " + t.slice(0, 600));
    noOverflow("карточка");
  })()`;
  const pages = await inApp(["/?agent=helper"], { localModels, afterRoute, shot: "card", waitMs: 2500, prepare: async (env) => { writeModelServerConfig(env, true); await prepareLocalAgent(env); } });
  assert.deepEqual(problems(pages), [], "ошибки на странице");
  // Страница агента: поля Codex без «глубины рассуждений».
  const page = await inApp(["/agent/helper"], { localModels, waitMs: 2500, prepare: async (env) => { writeModelServerConfig(env, true); await prepareLocalAgent(env); }, afterRoute: `(async () => {${PAGE_HELPERS}
    if (document.querySelector('select[name="effort"]')) fail("у агента на модели этой машины — выбор глубины рассуждений");
    if (!document.querySelector('select[name="approvalPolicy"]')) fail("страница агента не открылась");
    if (!/на этом компьютере/.test(document.querySelector("main").innerText)) fail("подсказка модели");
  })()` });
  assert.deepEqual(problems(page), [], "страница агента");
});

for (const width of [700, 760, 1070]) {
  test(`узкое окно ${width} px: карточка и мастер без прокрутки вбок`, { skip, timeout: 120_000 }, async () => {
    const localModels = fakeLocal({ external: [{ id: "fedcba9876543210", source: "lmstudio", name: "lmstudio-community/Qwen3.5-9B-Instruct-GGUF/Qwen3.5-9B-Instruct-Q4_K_M-very-long-file-name-for-wrapping.gguf", size: 5.6 * GiB, info: { title: "Qwen3.5 9B Instruct", sizeLabel: "9B", quant: "Q4_K_M", architecture: "qwen35" } }] });
    const pages = await inApp(["/settings", "/new-agent?fresh=1"], { localModels, width, waitMs: 1500, shot: `w${width}`, prepare: (env) => writeModelServerConfig(env, true), afterRoute: `(async () => {${PAGE_HELPERS}
      if (location.hash.startsWith("#/settings")) { await until(() => card()?.querySelector('[data-act="install"]')); card()?.scrollIntoView(); }
      else { [...document.querySelectorAll(".choice")].find((c) => /Модель на этом компьютере/.test(c.innerText))?.click(); await pause(200); }
      noOverflow(location.hash);
    })()` });
    assert.deepEqual(problems(pages), [], "вылезает за окно");
  });
}

test("Настройки: уже скачанные модели Ollama и LM Studio — «как в каталоге» и «своя модель», «Использовать» без копии; в работе — «Забыть модель», пропал — причина и каталог", { skip, timeout: 180_000 }, async () => {
  const calls = [];
  const external = [
    { id: "aaaaaaaaaaaaaaaa", source: "ollama", name: "hf.co/unsloth/Qwen3.5-9B-GGUF:Q4_K_M", path: "/o/1", size: BIG.size, catalogId: BIG.id, verified: true, verifiedBy: "ollama", info: { title: "Qwen3.5 9B", sizeLabel: "9B", quant: "Q4_K_M", architecture: "qwen35" } },
    { id: "bbbbbbbbbbbbbbbb", source: "lmstudio", name: "lmstudio-community/Mistral-7B/Mistral-7B-Q4_K_M.gguf", path: "/l/2", size: 4.4 * GiB, catalogId: null, verified: false, info: { title: "Mistral 7B", sizeLabel: "7B", quant: "Q4_K_M", architecture: "llama" } },
    { id: "cccccccccccccccc", source: "lmstudio", name: "unsloth/Qwen3.5-4B-GGUF/Qwen3.5-4B-Q4_K_M.gguf", path: "/l/3", size: SMALL.size, catalogId: SMALL.id, verified: false, info: null },
  ];
  const listPages = await inApp(["/settings"], { localModels: fakeLocal({ calls, external }), waitMs: 600, shot: "external", afterRoute: `(async () => {${PAGE_HELPERS}
    if (!await until(() => card()?.querySelector('[data-external="aaaaaaaaaaaaaaaa"]'))) { fail("нет списка: " + text().slice(0, 300)); return; }
    has(/Уже скачанные модели на этом компьютере/, "заголовок");
    has(/без копии и без скачивания/, "подсказка: на месте");
    has(/Ollama: hf\\.co\\/unsloth\\/Qwen3\\.5-9B-GGUF:Q4_K_M · 5\\.\\d ГБ.*как в каталоге: Qwen3\\.5 9B \\(проверено Ollama при скачивании\\)/, "Ollama — как в каталоге, проверил Ollama");
    has(/Qwen3\\.5-4B-Q4_K_M\\.gguf · 2\\.\\d ГБ — похоже на Qwen3\\.5 4B из каталога — сверю при выборе/, "по размеру — только «похоже»");
    has(/LM Studio: lmstudio-community\\/Mistral-7B\\/Mistral-7B-Q4_K_M\\.gguf · 4\\.\\d ГБ · Mistral 7B · 7B · Q4_K_M · llama — своя модель — без гарантий/, "LM Studio — своя");
    has(/Своя модель — без гарантий: панель её не проверяла/, "честное предупреждение");
    noOverflow("список");
    // Своя и «похоже» (sha может не сойтись) — с вопросом; отказ — ничего не выбрано.
    const asked = [];
    window.confirm = (q) => { asked.push(q); return false; };
    card().querySelector('[data-external="cccccccccccccccc"] [data-act="use-external"]').click();
    if (!/по размеру похожа на Qwen3\\.5 4B.*своя модель, без гарантий/.test(asked[0] ?? "")) fail("«похоже» — без вопроса: " + asked[0]);
    window.confirm = (q) => { asked.push(q); return true; };
    card().querySelector('[data-external="bbbbbbbbbbbbbbbb"] [data-act="use-external"]').click();
    if (!/своя модель, без гарантий/.test(asked[1] ?? "")) fail("своя — без вопроса");
    await pause(400);
    card().querySelector(".lm-external")?.scrollIntoView();
  })()` });
  assert.deepEqual(problems(listPages), [], "ошибки на странице");
  assert.deepEqual(calls.filter((c) => c.use), [{ use: "bbbbbbbbbbbbbbbb", enable: true }], "выбрана своя модель, сервер включается");

  // В работе: откуда, размер, «как в каталоге», сервер готов, «Забыть модель» — remove external.
  const inUse = [];
  const usingPages = await inApp(["/settings"], { localModels: fakeLocal({ calls: inUse, external: [external[0]], enabled: true,
    using: { source: "ollama", name: external[0].name, size: BIG.size, catalogId: BIG.id, state: "present" },
    server: { enabled: true, running: true, status: { state: "ready", memory: { rssMb: 6100 } } } }), waitMs: 600, shot: "external-using",
    // В настройке на диске — путь этой находки: страница видит только «используется».
    prepare: (env) => { mkdirSync(dirname(configFile(env)), { recursive: true }); writeFileSync(configFile(env), JSON.stringify({ enabled: true, engine: "b13368-vulkan", model: "sha256-blob", template: BIG.template, modelPath: external[0].path, modelSource: "ollama" })); },
    afterRoute: `(async () => {${PAGE_HELPERS}
    if (!await until(() => card()?.querySelector('[data-external-use="present"]'))) { fail("нет блока модели в работе: " + text().slice(0, 300)); return; }
    has(/Используется: hf\\.co\\/unsloth\\/Qwen3\\.5-9B-GGUF:Q4_K_M из Ollama, 5\\.\\d ГБ/, "что в работе");
    has(/как в каталоге: Qwen3\\.5 9B \\(проверено Ollama при скачивании\\)/, "по sha — модель каталога");
    has(/Сервер моделей: готов/, "сервер");
    has(/используется/, "в списке — отмечена");
    hasNot(/Установить Qwen3\\.5 9B/, "скачивать не предлагается");
    if (card().querySelector('[data-act="use-external"]')) fail("у модели в работе — «Использовать»");
    noOverflow("в работе");
    card().scrollIntoView();
    window.confirm = () => true;
    card().querySelector('[data-act="forget"]').click();
    await pause(400);
  })()` });
  assert.deepEqual(problems(usingPages), [], "ошибки на странице");
  assert.deepEqual(inUse.filter((c) => c.remove), [{ remove: "external", model: null }], "«Забыть» — только забыть");

  // Файл пропал из LM Studio: причина, выход — выбрать снова или скачать из каталога; включать нечего.
  const missingPages = await inApp(["/settings"], { localModels: fakeLocal({ external: [], enabled: true,
    using: { source: "lmstudio", name: "Mistral-7B-Q4_K_M.gguf", size: 4.4 * GiB, catalogId: null, state: "missing" } }), waitMs: 600, shot: "external-missing", afterRoute: `(async () => {${PAGE_HELPERS}
    if (!await until(() => card()?.querySelector('[data-warn="external-missing"]'))) { fail("нет причины: " + text().slice(0, 300)); return; }
    has(/Файл модели пропал: его удалили или переместили в LM Studio/, "причина");
    has(/Своя модель — без гарантий/, "своя — предупреждение");
    if (!card().querySelector('[data-act="install"]')) fail("нет выхода «скачать из каталога»");
    if (card().querySelector('[data-act="enable"], [data-act="disable"]')) fail("включать пропавший файл");
    if (!card().querySelector('[data-act="forget"]')) fail("нет «Забыть модель»");
    noOverflow("пропал");
    card().scrollIntoView();
  })()` });
  assert.deepEqual(problems(missingPages), [], "ошибки на странице");
});

test("Настройки: уже скачанная модель не запустилась — свои слова без «Скачать заново»: выбрать другую или скачать из каталога", { skip, timeout: 120_000 }, async () => {
  const pages = await inApp(["/settings"], { localModels: fakeLocal({ enabled: true,
    using: { source: "lmstudio", name: "Odd-Model.gguf", size: 3 * GiB, catalogId: null, state: "present" },
    server: { enabled: true, running: true, status: { state: "failed", lastError: { kind: "model_load_failed", at: new Date().toISOString() } } } }), waitMs: 600, afterRoute: `(async () => {${PAGE_HELPERS}
    if (!await until(() => card()?.querySelector('[data-external-use="present"]'))) { fail("нет блока: " + text().slice(0, 300)); return; }
    has(/Сервер моделей: ошибка — эта модель не запускается движком панели — выберите другую или скачайте модель из каталога/, "причина своими словами");
    hasNot(/Скачать заново/, "кнопки «Скачать заново» здесь нет — и в тексте её нет");
    noOverflow("не запустилась");
  })()` });
  assert.deepEqual(problems(pages), [], "ошибки на странице");
});
