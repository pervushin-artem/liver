// Общее для тестов вида панели в настоящем окне Liver (test-web-ux.mjs, test-web-ux-pages.mjs):
// подготовка данных, подмена службы и запуск окна Electron без показа на экране.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { removeTestDir } from "./cleanup.mjs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { launchAuthorization } from "../../web-panel/auth.mjs";
import { startServer } from "../../web-panel/server.mjs";
import { cleanEnv, cleanPanelOptions } from "./clean-machine.mjs";
import { translator } from "../../console-core/i18n.mjs";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const ELECTRON = join(ROOT, "desktop", "node_modules", "electron", "dist", process.platform === "win32" ? "electron.exe" : process.platform === "darwin" ? "Electron.app/Contents/MacOS/Electron" : "electron");
export const HARNESS = join(ROOT, "tests", "fixtures", "desktop-e2e.cjs");
export const skip = !existsSync(ELECTRON) ? "нет Electron (npm ci в desktop)"
  : process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY ? "нет экрана (Linux без DISPLAY)" : false;
export const SHOTS = process.env.LIVER_E2E_UX_SHOTS || "";
export const token = (n) => `${100000000 + n}:${"A".repeat(35)}`;

// Агенты: id, движок, проект, название, состояние в снимке службы.
export const AGENTS = [
  { id: "planner", engine: "claude", project: "home", purpose: "Планировщик дня", state: "working", label: "работает" },
  { id: "mail", engine: "claude", project: "home", purpose: "Почтовый помощник", state: "idle", label: "простаивает", noToken: true },
  { id: "producer", engine: "claude", project: "video", purpose: "Продюсер канала", state: "sleeping", label: "спит" },
  { id: "cutter", engine: "codex", project: "video", purpose: "Монтажёр", state: "idle", label: "простаивает" },
];

// Секретарь вне реестра — только в снимке службы.
export const RESERVE_SECRETARY = "desk";

export async function prepare(env) {
  const { addProject, emptyConfig, saveConfig } = await import("../../console-core/config.mjs");
  const { createAgent } = await import("../../console-core/provision.mjs");
  const { configPath, stateDirOf } = await import("../../console-core/paths.mjs");
  const path = configPath(env);
  let config = emptyConfig();
  config = addProject(config, { id: "home", name: "Дом", workDir: join(env.AGENT_CONSOLE_HOME, "..", "home") });
  config = addProject(config, { id: "video", name: "Канал", workDir: join(env.AGENT_CONSOLE_HOME, "..", "video") });
  saveConfig(config, path);
  for (const [i, a] of AGENTS.entries()) {
    createAgent({ id: a.id, engine: a.engine, project: a.project, purpose: a.purpose, token: token(i), allowedUsers: ["42"], prompt: "роль" }, { env, path, writeToken: () => {} });
    // Агент без токена: файл токена пустой (как после «Убрать токен»).
    if (a.noToken) writeFileSync(join(stateDirOf({ id: a.id, engine: a.engine }, env), ".env"), "");
  }
}

export function writeService(env) {
  const now = new Date().toISOString();
  mkdirSync(join(env.AGENT_CONSOLE_HOME, "runtime"), { recursive: true });
  writeFileSync(join(env.AGENT_CONSOLE_HOME, "runtime", "status.json"), JSON.stringify({
    version: 1, supervisor: { pid: process.pid, mode: "headless", startedAt: now }, writtenAt: now,
    agents: [...AGENTS.map((a) => ({ key: `${a.engine}:${a.id}`, kind: a.engine, name: a.purpose, state: a.state, label: a.label, since: now, lastActivity: now })),
      // Секретарь в резерве: выключен намеренно — своя строка, не «Требуют внимания».
      { key: `secretary:${RESERVE_SECRETARY}`, kind: "secretary", name: RESERVE_SECRETARY, state: "reserve", label: "в резерве", since: now, lastActivity: null }],
  }));
}

export const fakeAccounts = () => ({ status: async () => ({ claude: { installed: true, connected: true, plan: "max" }, codex: { installed: true, connected: true, plan: "plus" } }) });

// Страница готова: нарисована нужная (app.js, routePath) и получила данные, которые попросила (quiet в
// desktop-e2e.cjs). Сколько это занимает, зависит от машины. Без входа — страница сервера, без app.js.
const DRAWN = 'typeof routePath !== "undefined" && routePath === route.split("?")[0]';
const LOADED = 'document.readyState === "complete"';

export async function inApp(routes, { lang, afterRoute, width, height, shot, login = true }) {
  const home = mkdtempSync(join(tmpdir(), "ac-ux-"));
  const env = cleanEnv(home);
  mkdirSync(env.AGENT_CONSOLE_HOME, { recursive: true });
  writeFileSync(join(env.AGENT_CONSOLE_HOME, "settings.json"), JSON.stringify({ language: lang, consoles: "liver" }));
  await prepare(env);
  writeService(env);
  const service = setInterval(() => writeService(env), 5000);
  const secret = "ux-e2e-secret-0123456789abcdef";
  // codeChanged: на диске другая версия — плашка «Установлена новая версия».
  const server = await startServer({ env, port: 0, secret, ...cleanPanelOptions(), startSupervisor: async () => {}, accounts: fakeAccounts(), codeChanged: () => true });
  try {
    let url = `http://127.0.0.1:${server.port}/`;
    if (login) {
      const response = await fetch(`http://127.0.0.1:${server.port}/api/launch-code`, { method: "POST", headers: { Authorization: launchAuthorization(secret).header } });
      url = (await response.json()).url;
    }
    const jobFile = join(home, "job.json"), reportFile = join(home, "report.json");
    const capture = SHOTS && shot ? join(SHOTS, `ux-${shot}-{i}.png`) : undefined;
    if (capture) mkdirSync(SHOTS, { recursive: true });
    writeFileSync(jobFile, JSON.stringify({ url, routes, ready: login ? DRAWN : LOADED, quiet: true, afterRoute, capture, width, height }));
    await promisify(execFile)(ELECTRON, [HARNESS, jobFile, reportFile], { windowsHide: true, timeout: 170_000 });
    const { pages } = JSON.parse(readFileSync(reportFile, "utf8"));
    // Окно не дошло до страниц (desktop-e2e.cjs, «(load)») — его ошибка в тексте отказа.
    assert.deepEqual(pages.map((p) => p.route), routes, `открылись все страницы: ${pages.filter((p) => p.route === "(load)").map((p) => p.errors.join(" | ")).join("; ")}`);
    return pages;
  } finally {
    clearInterval(service);
    server.server.closeAllConnections?.();
    await new Promise((resolve) => server.server.close(resolve));
    removeTestDir(home);
  }
}
export const problems = (pages) => pages.filter((p) => p.errors.length).map((p) => `${p.route}: ${p.errors.join(" | ")}`);
